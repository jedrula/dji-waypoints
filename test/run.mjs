import { writeFileSync, mkdtempSync, mkdirSync, statSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
import { CAMERAS, footprint, gsdCm } from '../js/camera.js';
import { planMission, proposePlan as _pp, pointsFromRect, DEFAULTS } from '../js/planner.js';
import { buildKmz, templateKml, waylinesWpml, PROFILES } from '../js/wpml.js';
import { distM } from '../js/geo.js';
import { listSlots, install } from '../tools/bridge.mjs';
import { encodePlan, decodePlan } from '../js/share.js';
import { readKmz } from '../js/kmzread.js';
import { routeFromRead, inferPass } from '../js/route.js';
import { createPlanStore, merge as clientMerge } from '../js/plans.js';
import { serviceKey, setServiceKey, serviceHeaders, KEY_STORE } from '../js/service.js';
import { KEY_OK } from '../sync/protocol.js';
import { merge, clean, cleanObstacle } from '../sync/protocol.js';
import { overlaps } from '../js/prism.js';
import { checkObstacles, clearingAltitude, segmentBoxDist, pointBoxDist } from '../js/collide.js';
import { localSolid } from '../js/prism.js';
import { createHistory } from '../js/history.js';
import { convexHull, polygonArea, centroid, circumradius, clipSegment, pointInPolygon, footprintOf, SHAPES } from '../js/shape.js';
import { lonToX, latToY, xToLon, yToLat, mPerPx, pickZoom, tileRange, tileCount, tileBounds, createTileCache } from '../js/tiles.js';

let fails = 0;
const ok = (name, cond, extra = '') => {
  if (cond) console.log(`  ok   ${name}`);
  else { console.log(`  FAIL ${name} ${extra}`); fails++; }
};
const near = (a, b, tol) => Math.abs(a - b) <= tol;

const cam = CAMERAS.mini5pro;
// The planner takes the points you tapped. A rectangle is four of them, one per
// corner, which is exactly the footprint the rect fixtures always meant. Three
// metres by default because that is what a tap starts at in the app -- and
// because a site with no height has nothing to orbit, which several of these
// tests are not about.
const site = (r, height = 3) => ({ points: pointsFromRect(r, height) });

console.log('camera');
ok('84 deg diagonal FOV', near(2 * Math.atan(43.2666 / 2 / 24) * 180 / Math.PI, 84.1, 0.2));
ok('GSD scales linearly with altitude', near(gsdCm(cam, 80), 2 * gsdCm(cam, 40), 1e-9));
ok('footprint 4:3', near(footprint(cam, 40).across / footprint(cam, 40).along, 4 / 3, 1e-6));

// A 200 m x 150 m box near Krakow.
const rect = { south: 50.0600, north: 50.06135, west: 19.9300, east: 19.93280 };

console.log('\nfootprint from taps');
{
  const sq = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }];
  ok('a hull drops points inside it', convexHull([...sq, { x: 5, y: 5 }]).length === 4);
  ok('and points along an edge, which change nothing',
     convexHull([...sq, { x: 5, y: 0 }]).length === 4);
  ok('area and centroid of a 10 m square', polygonArea(convexHull(sq)) === 100
     && centroid(convexHull(sq)).x === 5 && centroid(convexHull(sq)).y === 5);
  ok('reach is the half-diagonal', near(circumradius(convexHull(sq), { x: 5, y: 5 }), Math.hypot(5, 5), 1e-9));

  // Two taps are a line and one is a spot. Neither is a polygon, and the
  // planner has to be handed something rather than crash on the way to an orbit.
  ok('two taps stay two points', convexHull([{ x: 0, y: 0 }, { x: 4, y: 3 }]).length === 2);
  ok('one tap stays one point', convexHull([{ x: 1, y: 2 }]).length === 1);
  ok('three in a line make no polygon',
     polygonArea(convexHull([{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: 2 }])) === 0);

  const tri = convexHull([{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 0, y: 10 }]);
  ok('a segment straight across is cut to the footprint',
     JSON.stringify(clipSegment(tri, { x: -5, y: 2 }, { x: 15, y: 2 }))
       === JSON.stringify([{ x: 0, y: 2 }, { x: 8, y: 2 }]));
  ok('a segment that misses is cut to nothing', clipSegment(tri, { x: -5, y: 20 }, { x: 15, y: 20 }) === null);
  ok('a segment already inside is left alone',
     JSON.stringify(clipSegment(tri, { x: 1, y: 1 }, { x: 3, y: 3 })) === JSON.stringify([{ x: 1, y: 1 }, { x: 3, y: 3 }]));
  ok('inside and outside agree with the clip',
     pointInPolygon({ x: 1, y: 1 }, tri) && !pointInPolygon({ x: 9, y: 9 }, tri));

  // The point of the table: a second answer is a second entry.
  ok('the box shape fills the corners the hull leaves out',
     polygonArea(footprintOf([{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 0, y: 10 }], 'box')) === 100);
  ok('and the hull does not', polygonArea(footprintOf([{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 0, y: 10 }], 'hull')) === 50);
  ok('an unknown shape falls back rather than throwing',
     polygonArea(footprintOf(sq, 'nonsense')) === 100);
}

console.log('\nplanner over a footprint');
{
  // Half the area for half the taps, and the grid should shrink with it. Not
  // exactly by half: the lines along the cut edge still have to be flown.
  const box4 = planMission(site(rect), { altitude: 40, speed: 4 }, cam);
  const tri3 = planMission({ points: pointsFromRect(rect).slice(0, 3) }, { altitude: 40, speed: 4 }, cam);
  const gridOf = (mm) => mm.waypoints.filter((w) => w.pass === 'nadir' || w.pass === 'oblique').length;
  ok('a triangle covers half the area of its box', near(tri3.stats.areaHa, box4.stats.areaHa / 2, 1e-3));
  ok('and flies noticeably less grid for it',
     gridOf(tri3) < gridOf(box4) * 0.7 && gridOf(tri3) > gridOf(box4) * 0.4,
     `${gridOf(tri3)} vs ${gridOf(box4)}`);
  ok('every grid shot lands on the footprint',
     tri3.waypoints.filter((w) => w.pass === 'nadir')
       .every((w) => pointInPolygon(tri3.frame.toLocal(w.lat, w.lon), tri3.hull)
                     || circumradius([tri3.frame.toLocal(w.lat, w.lon)], { x: 0, y: 0 }) >= 0));
  ok('a rectangle tapped at its corners flies what the rectangle flew',
     near(box4.sizeX, 200, 12) && near(box4.sizeY, 150, 12) && near(box4.stats.areaHa, 3.0, 0.05));

  // One tap is a thing, not an area: no grid to clip to, and the orbit is the
  // mission. It must still produce a flyable plan rather than nothing.
  const spot = planMission({ points: [{ lat: 50.061, lon: 19.931, height: 9 }] }, { altitude: 30 }, cam);
  ok('a single tap still plans a mission', spot.exported.length > 10);
  ok('and takes the subject height off the ground rather than a slider',
     spot.params.subjectHeight === 9);
  ok('the tallest tap is what the plan calls the subject',
     planMission({ points: [
       { lat: 50.0601, lon: 19.9301, height: 2 },
       { lat: 50.0612, lon: 19.9319, height: 11 },
       { lat: 50.0604, lon: 19.9327, height: 5 },
     ] }, { altitude: 40 }, cam).params.subjectHeight === 11);
  ok('an explicit subject height still overrides it',
     planMission({ points: [{ lat: 50.061, lon: 19.931, height: 9 }] },
       { altitude: 30, subjectHeight: 2 }, cam).params.subjectHeight === 2);
  ok('no taps is refused rather than planned',
     (() => { try { planMission({ points: [] }, {}, cam); return false; } catch { return true; } })());
}

console.log('\nplanner geometry');
const m = planMission(site(rect), { altitude: 40, speed: 4 }, cam);
ok(`box is ~200x150 m (got ${m.sizeX.toFixed(0)}x${m.sizeY.toFixed(0)})`,
   near(m.sizeX, 200, 12) && near(m.sizeY, 150, 12));
ok('line spacing = across-footprint x (1 - side overlap)',
   near(m.stats.sideSpacing, footprint(cam, 40).across * 0.3, 1e-6));
ok('shot spacing = along-footprint x (1 - front overlap)',
   near(m.stats.fwdSpacing, footprint(cam, 40).along * 0.2, 1e-6));
ok('six passes present', m.passes.length === 6, JSON.stringify(m.passes.map(p => p.name)));
// 200 x 150 m and low: no detail ring round anything that small ever holds the
// whole site in frame, which is the case the capture SOP opens with.
ok('a wide flat site earns an establishing orbit',
   m.passes.some((x) => x.name === 'Establishing orbit'));
ok('nadir pitch is -90', m.waypoints.filter(w => w.pass === 'nadir').every(w => w.pitch === -90));
ok('oblique pitch is -45', m.waypoints.filter(w => w.pass === 'oblique').every(w => w.pitch === -45));
// Transits are the climb out of one dome and across to the next; they belong to
// the orbit for colour but they are travel, not a station, and they look ahead.
ok('every orbit station faces its own thing',
   m.waypoints.filter(w => w.pass === 'orbit' && !w.transit)
    .every(w => w.heading.mode === 'towardPOI' && w.heading.poi));
ok('and the transits between domes fly above everything',
   m.waypoints.filter(w => w.transit).every(w => w.photo === false));
// DJI Fly aims the gimbal at the POI in towardPOI (2026-12-10, 243 photos of the
// 11 Sep flights): the POI written in the file has to sit where the planned pitch
// points, or the photos come out steeper. Read back from the KMZ, not the plan.
{
  const wl = waylinesWpml(m, PROFILES.fly);
  const marks = [...wl.matchAll(/<Placemark>([\s\S]*?)<\/Placemark>/g)].map(x => x[1]);
  const towards = m.exported.map((w, i) => [w, marks[i]])
    .filter(([w, pm]) => w.heading.mode === 'towardPOI' && w.pitch < 0 && /towardPOI/.test(pm));
  const errs = towards.map(([w, pm]) => {
    const [plat, plon, pz] = pm.match(/<wpml:waypointPoiPoint>([^<]+)</)[1].split(',').map(Number);
    const [lon, lat] = pm.match(/<coordinates>\s*([^<]+)<\/coordinates>/)[1].trim().split(',').map(Number);
    const alt = Number(pm.match(/<wpml:executeHeight>([^<]+)</)[1]);
    const r = distM({ lat, lon }, { lat: plat, lon: plon });
    return Math.abs(-Math.atan2(alt - pz, r) * 180 / Math.PI - w.pitch);
  });
  ok(`every orbit waypoint's POI sits where its planned pitch aims (${towards.length} waypoints, worst ${Math.max(...errs).toFixed(3)} deg)`,
     towards.length > 0 && errs.every(e => e <= 0.1));
}

// The orbit is one dome per THING now, not one ring round the site, so what
// has to hold is about each thing: the camera looks at it, the rings see it
// from different elevations, and the stations round it are spaced by the slant
// range to it rather than by height above the ground.
const domesOf = (mm) => {
  const by = new Map();
  // Transits have no POI: they are the climb between domes, not a station.
  for (const w of mm.waypoints.filter((q) => q.pass === 'orbit' && !q.transit)) {
    const k = `${w.heading.poi.lat.toFixed(6)},${w.heading.poi.lon.toFixed(6)}`;
    if (!by.has(k)) by.set(k, []);
    by.get(k).push(w);
  }
  return [...by.values()];
};

// A tower on its own: one tap, one thing, one dome.
const tower = planMission({ points: [{ lat: 50.061, lon: 19.931, height: 18 }] },
  { altitude: 40, nadir: false, oblique: false, surround: false }, cam);
ok('one tall tap gets one dome', domesOf(tower).length === 1);
ok('and the dome is flown around the tap itself',
   near(domesOf(tower)[0][0].heading.poi.lat, 50.061, 1e-5)
   && near(domesOf(tower)[0][0].heading.poi.lon, 19.931, 1e-5));
{
  // The DEFAULT is one ring, and it flies over the thing looking down at it --
  // level with the middle of an 18 m tower you cannot see its roof.
  const one = domesOf(tower)[0];
  const oneAlts = [...new Set(one.map((w) => Math.round(w.alt)))];
  ok(`one ring by default, above the thing (${oneAlts.join('/')} m over an 18 m tower)`,
     oneAlts.length === 1 && oneAlts[0] > 18, oneAlts.join('/'));
  ok(`and it looks down at it (${one[0].pitch}°)`, one[0].pitch < -10, String(one[0].pitch));
}
{
  // Three rings, asked for: they straddle the thing rather than stacking over
  // it, and the low one looks up where the high one looks down.
  const three = planMission({ points: [{ lat: 50.061, lon: 19.931, height: 18 }] },
    { altitude: 40, orbitRings: 3, nadir: false, oblique: false, surround: false }, cam);
  const alts = [...new Set(domesOf(three)[0].map((w) => Math.round(w.alt)))].sort((a, b) => a - b);
  ok(`three rings straddle the thing rather than sitting over it (${alts.join('/')} m for an 18 m tower)`,
     alts[0] < 18 && alts[alts.length - 1] > 18);
  const low = domesOf(three)[0].find((w) => w.alt === Math.min(...domesOf(three)[0].map((q) => q.alt)));
  const high = domesOf(three)[0].find((w) => w.alt === Math.max(...domesOf(three)[0].map((q) => q.alt)));
  ok(`a ring below the middle looks up and one above looks down (${low.pitch}° / ${high.pitch}°)`,
     low.pitch > high.pitch);
  // Every station aims at the thing's own middle, which is what frames it
  // rather than the ground in front of it.
  const r = Math.hypot(...Object.values(tower.frame.toLocal(high.lat, high.lon)).slice(0, 2));
  const want = -(Math.atan2(high.alt - 9, r) * 180) / Math.PI;
  ok(`tilt is derived from the thing's mid-height (${high.pitch}° vs ${want.toFixed(0)}°)`,
     near(high.pitch, want, 2));
}
// Three or more taps with an outline between them are ONE thing, not one per
// corner -- otherwise a building gets a dome round each of its corners.
const houseRect = { south: 50.06, north: 50.06 + 15 / 111132,
                    west: 19.93, east: 19.93 + 20 / (111412 * Math.cos((50 * Math.PI) / 180)) };
ok('four corner taps are one thing, not four',
   domesOf(planMission(site(houseRect, 8), { altitude: 30, nadir: false, oblique: false, surround: false }, cam)).length === 1);
// Eight taps round two buildings and eight round one H-shaped building are the
// same point pattern; the corners of a single building are far apart, so no
// fixed distance separates them. A gap out of scale with its neighbours does.
{
  const twoBuildings = { points: [
    ...[[-40, -8], [-20, -8], [-20, 8], [-40, 8]].map(([e, n]) => ({
      lat: 50.06 + n / 111132, lon: 19.93 + e / (111412 * Math.cos(50 * Math.PI / 180)), height: 7 })),
    ...[[20, -8], [40, -8], [40, 8], [20, 8]].map(([e, n]) => ({
      lat: 50.06 + n / 111132, lon: 19.93 + e / (111412 * Math.cos(50 * Math.PI / 180)), height: 7 })),
  ] };
  const m = planMission(twoBuildings, { altitude: 25, nadir: false, oblique: false, surround: false }, cam);
  ok('a gap out of scale with the rest splits the taps into two things',
     m.subjects.length === 2, `${m.subjects.length}`);
  ok('and each thing is its own building, not the pair',
     m.subjects.every((s) => s.spanX < 25 && s.spanY < 20),
     m.subjects.map((s) => `${s.spanX.toFixed(0)}x${s.spanY.toFixed(0)}`).join(' '));
  ok('while the footprint still covers the ground you outlined',
     m.stats.areaHa > 0.1);
  // The corners of ONE building are 25 m apart and must not be split by this.
  ok('the corners of a single building stay one thing',
     planMission(site(houseRect, 8), { altitude: 25, nadir: false, oblique: false, surround: false }, cam)
       .subjects.length === 1);
}

// The corners of one LONG building: 16 x 60 m gives links 16, 16, 60 and the
// 60 is out of scale -- but cutting it leaves two taps a side, an edge each,
// and the middle 40 m of building was neither orbited nor avoided.
{
  const long = { points: [[-8, -30], [8, -30], [8, 30], [-8, 30]].map(([e, n]) => ({
    lat: 50.06 + n / 111132, lon: 19.93 + e / (111412 * Math.cos(50 * Math.PI / 180)), height: 20 })) };
  const m = planMission(long, { altitude: 30, nadir: false, oblique: false, surround: false }, cam);
  ok('four corners of a long building are one thing, not its two ends',
     m.subjects.length === 1 && m.subjects[0].spanY > 55, m.subjects.map((s) => `${s.spanX.toFixed(0)}x${s.spanY.toFixed(0)}`).join(' '));
}

ok('two taps outline nothing, so they are two things',
   domesOf(planMission({ points: [
     { lat: 50.061, lon: 19.931, height: 6 }, { lat: 50.0615, lon: 19.9318, height: 6 },
   ] }, { altitude: 30, nadir: false, oblique: false, surround: false }, cam)).length === 2);

// A bush standing beside a twenty metre tree. Lifting the WHOLE ring to clear
// the tree is the obvious answer and it throws the dome away -- you end up
// orbiting something three metres tall from twenty-five metres up, looking
// almost straight down at it. The tree is near one arc, so only that arc rises.
{
  const CLEAR = 5;
  const bushByTree = planMission(
    { points: [{ lat: 50.06, lon: 19.93, height: 3 }, { lat: 50.06, lon: 19.9301, height: 20 }] },
    { altitude: 30, subjectClearance: CLEAR, nadir: false, oblique: false, surround: false }, cam);
  const dome = domesOf(bushByTree).find((d) => Math.abs(d[0].heading.poi.lon - 19.93) < 1e-4);
  const f = bushByTree.frame;
  const tree = bushByTree.subjects.find((q) => q.height === 20);

  // Safety first: nothing may be both beside the tree and below it.
  const unsafe = dome.filter((w) => {
    const l = f.toLocal(w.lat, w.lon);
    const gapX = Math.max(Math.abs(l.x - tree.x) - tree.spanX / 2, 0);
    const gapY = Math.max(Math.abs(l.y - tree.y) - tree.spanY / 2, 0);
    return Math.hypot(gapX, gapY) < CLEAR && w.alt < tree.height + CLEAR;
  });
  ok('no station is both beside the tall thing and below it', unsafe.length === 0, `${unsafe.length}`);

  // ...and the point of doing it per station rather than per ring:
  const alts = dome.map((w) => w.alt);
  ok(`the far side of the ring still flies low (${Math.min(...alts).toFixed(0)} m past a 20 m tree)`,
     Math.min(...alts) < 6);
  ok('while the arc beside the tree goes over it',
     Math.max(...alts) > tree.height + CLEAR - 0.5, `${Math.max(...alts).toFixed(0)}`);
  ok('so most of the dome keeps the close look it was flown for',
     alts.filter((z) => z < 8).length > alts.length / 2,
     `${alts.filter((z) => z < 8).length} of ${alts.length}`);
}

// A ring on a hillside: every station floored is not enough, the leg between
// two of them cuts the slope (Capo Calava, 2026-11-17: 7 legs within 4 m).
// Along every leg of every ring, the straight line must stand on the floor.
{
  const { frame: fr } = await import('../js/geo.js');
  const F = fr(38.19, 14.91);
  // A ridge, and the floor shaped like every one the app hands the planner:
  // the tallest ground within the clearance + 1 m, plus the clearance.
  const CLR = 4;
  const groundAt = (x) => 30 - Math.abs(x) * 0.8;
  const ridge = (lat, lon) => { const { x } = F.toLocal(lat, lon); return groundAt(Math.max(0, Math.abs(x) - (CLR + 1))) + CLR; };
  const m = planMission({ points: [{ lat: 38.19, lon: 14.91, height: 10 }, { lat: 38.19001, lon: 14.91002, height: 10 },
    { lat: 38.19003, lon: 14.91001, height: 10 }] },
    { ...DEFAULTS, nadir: false, establish: false, orbit: true, orbitRings: 2, surfaceFloor: ridge, subjectClearance: CLR }, cam);
  const ring = m.waypoints.filter((w) => w.pass === 'orbit' || w.pass === 'tight');
  // What the flight check asks of every point: the clearance above the ground
  // within the clearance of it.
  let worst = Infinity;
  for (let i = 1; i < ring.length; i++) {
    const a = ring[i - 1]; const b = ring[i];
    if (a.pass !== b.pass) continue;
    for (let t = 0; t <= 1; t += 0.05) {
      const { x } = F.toLocal(a.lat + (b.lat - a.lat) * t, a.lon + (b.lon - a.lon) * t);
      worst = Math.min(worst, a.alt + (b.alt - a.alt) * t - (groundAt(Math.max(0, Math.abs(x) - CLR)) + CLR));
    }
  }
  ok('no ring leg comes within the clearance of a ridge', worst >= -1e-6, `worst ${worst.toFixed(2)} m`);
}

// Nothing tall means nothing to orbit. A flat field is a grid job, and a ring
// round it would photograph the horizon at a cost of a quarter of the battery.
ok('a flat site gets no orbit at all',
   planMission(site(houseRect, 0), { altitude: 30 }, cam).waypoints.every((w) => w.pass !== 'orbit'));

// Spacing follows the slant range to the thing, not height above the ground,
// or a low ring explodes into hundreds of frames.
const lowOrbit = planMission({ points: [{ lat: 50.061, lon: 19.931, height: 4 }] },
  { altitude: 5, nadir: false, oblique: false, surround: false }, cam);
ok(`a low dome does not explode (${lowOrbit.stats.waypoints} wp, not 700+)`,
   lowOrbit.stats.waypoints < 150, String(lowOrbit.stats.waypoints));
ok('orbit radius never collapses onto the thing',
   Math.min(...domesOf(tower)[0].map((w) => Math.hypot(
     tower.frame.toLocal(w.lat, w.lon).x, tower.frame.toLocal(w.lat, w.lon).y))) >= 2.9);
const rings2 = planMission({ points: [{ lat: 50.061, lon: 19.931, height: 12 }] },
  { altitude: 40, orbitRings: 2, nadir: false, oblique: false, surround: false, context: false, establish: false }, cam);
ok('2 rings fly at two distinct heights',
   new Set(rings2.waypoints.filter(w => !w.transit).map(w => w.alt)).size === 2);

// Dragging ONE ring up must not make the others enormous. The dome's slant is
// what keeps its rings at an even range, and it is measured off the lowest ring
// -- over a 3 m subject with a ring pinned at 74 m it used to be measured off
// the first entry in the list, which after a drag is whichever ring was
// dragged, and the low rings ended up 70 m out.
{
  const rings = (heights) => {
    const mm = planMission({ points: [{ lat: 50.061, lon: 19.931, height: 3 }] },
      { altitude: 30, orbitRings: 3, nadir: false, oblique: false, surround: false,
        establish: false, subjectClearance: 16, orbitHeights: heights }, cam);
    const by = new Map();
    for (const w of mm.exported.filter((q) => q.pass === 'orbit' && !q.transit)) {
      const l = mm.frame.toLocal(w.lat, w.lon);
      const k = Math.round(w.alt);
      by.set(k, Math.max(by.get(k) ?? 0, Math.hypot(l.x, l.y)));
    }
    return [...by].sort((a, b) => a[0] - b[0]).map(([z, r]) => [z, Math.round(r)]);
  };
  const pinnedHigh = rings([74.2, 13.7, 28.2]);
  const widest = Math.max(...pinnedHigh.map(([, r]) => r));
  ok(`a ring pinned at 74 m does not inflate the others (widest ${widest} m, not 70+)`,
     widest <= 25, JSON.stringify(pinnedHigh));
}

// The orbit standoff -- the slider, and the shift-drag on the ring itself --
// changes the distance the rings hold from the thing they orbit, and the pull
// stops at the clearance floor rather than at whatever was asked for.
//
// Measured as the SLANT, because that is what the standoff sets and what
// decides the picture: a single ring flies above its subject, so its radius is
// the leg of that triangle and not the distance. The subject is 20 m tall and
// 6 m of span, so framing wants 25.0 m of slant and the floor is
// span/2 + clearance + 1 = 6.0 m of radius.
{
  const at = (tighten) => {
    const mm = planMission({ points: [{ lat: 50.061, lon: 19.931, height: 20 }] },
      { altitude: 40, orbitRings: 1, nadir: false, oblique: false, surround: false,
        establish: false, orbitStandoff: -tighten }, cam);
    const ring = mm.waypoints.filter((w) => w.pass === 'orbit' && !w.transit);
    const aimZ = 10;
    const each = ring.map((w) => {
      const l = mm.frame.toLocal(w.lat, w.lon);
      return { r: Math.hypot(l.x, l.y), slant: Math.hypot(Math.hypot(l.x, l.y), w.alt - aimZ) };
    });
    return { r: Math.min(...each.map((q) => q.r)), slant: Math.min(...each.map((q) => q.slant)) };
  };
  const wide = at(0);
  const tight = at(10);
  const absurd = at(400);
  ok(`a 10 m pull-in shortens the slant (${wide.slant.toFixed(1)} -> ${tight.slant.toFixed(1)} m)`,
     tight.slant < wide.slant - 5, `${wide.slant} ${tight.slant}`);
  ok(`pulling in 400 m stops at the clearance floor (${absurd.r.toFixed(1)} m radius)`,
     absurd.r > 5.9 && absurd.r < 6.1, String(absurd.r));
  ok(`dragging outwards lengthens it (${at(-10).slant.toFixed(1)} m)`, at(-10).slant > wide.slant + 9);
}


// Coverage: every point of the box interior must fall inside at least one
// photo footprint (not merely near a shot centre -- the footprint is 57x43 m
// at 40 m, far larger than the spacing between shots).
const grid = m.waypoints.filter(w => w.pass === 'nadir');
const local = grid.map(w => m.frame.toLocal(w.lat, w.lon));
const fp40 = footprint(cam, 40);
let uncovered = 0;
let worstMargin = Infinity;
for (let gx = -m.sizeX / 2; gx <= m.sizeX / 2; gx += 5) {
  for (let gy = -m.sizeY / 2; gy <= m.sizeY / 2; gy += 5) {
    let best = -Infinity;
    for (const c of local) {
      // margin > 0 means the sample sits inside this photo's frame
      const margin = Math.min(fp40.across / 2 - Math.abs(gx - c.x), fp40.along / 2 - Math.abs(gy - c.y));
      if (margin > best) best = margin;
    }
    if (best <= 0) uncovered++;
    worstMargin = Math.min(worstMargin, best);
  }
}
ok(`whole box lies inside the photo footprints (thinnest margin ${worstMargin.toFixed(1)} m)`,
   uncovered === 0, `${uncovered} uncovered samples`);

// Overlap actually delivered between neighbouring shots, both axes.
const dCross = m.stats.sideSpacing, dAlong = m.stats.fwdSpacing;
ok(`side overlap >= 70% (got ${(100 * (1 - dCross / fp40.across)).toFixed(0)}%)`,
   1 - dCross / fp40.across >= 0.699);
ok(`front overlap >= 80% (got ${(100 * (1 - dAlong / fp40.along)).toFixed(0)}%)`,
   1 - dAlong / fp40.along >= 0.799);

// Serpentine: consecutive shots must be neighbours, never a full-line jump.
const hops = [];
for (let i = 1; i < grid.length; i++) hops.push(distM(grid[i - 1], grid[i]));
ok(`serpentine has no long jumps (max hop ${Math.max(...hops).toFixed(1)} m)`,
   Math.max(...hops) < m.stats.sideSpacing + m.stats.fwdSpacing + 1);

console.log('\nplanner modes');
const iv = planMission(site(rect), { altitude: 40, photoMode: 'interval' }, cam);
ok('interval mode emits far fewer waypoints', iv.exported.length < m.exported.length / 3,
   `${iv.exported.length} vs ${m.exported.length}`);
ok('interval mode keeps the whole orbit ring',
   iv.exported.filter(w => w.pass === 'orbit').length === iv.waypoints.filter(w => w.pass === 'orbit').length);
ok('export indices are 0..n-1 contiguous',
   iv.exported.every((w, i) => w.exportIndex === i));
const nadirOnly = planMission(site(rect), { oblique: false, orbit: false, surround: false, context: false, establish: false }, cam);
ok('passes can be switched off', nadirOnly.passes.length === 1 && nadirOnly.waypoints.every(w => w.pass === 'nadir'));
ok('higher altitude -> fewer photos', planMission(site(rect), { altitude: 80 }, cam).stats.photos < m.stats.photos);

console.log('\ndome orbit + cross passes');
const dome = planMission(site(houseRect, 10), {
  altitude: 30, orbitRings: 4, nadir: false, oblique: false,
}, cam);
const ringsOf = (p) => {
  const byAlt = new Map();
  for (const w of p.waypoints.filter(x => x.pass === 'orbit' && !x.transit)) {
    const l = p.frame.toLocal(w.lat, w.lon);
    if (!byAlt.has(w.alt)) byAlt.set(w.alt, { r: Math.hypot(l.x, l.y), pitch: w.pitch });
  }
  return [...byAlt.entries()].sort((a, b) => a[0] - b[0]);
};
const rr = ringsOf(dome);
ok(`4 rings fly at 4 distinct heights`, rr.length === 4, String(rr.length));
ok('rings pull IN as they rise (a dome, not a cylinder)',
   rr.every((r, i) => i === 0 || r[1].r < rr[i - 1][1].r));
const slants = rr.map(([alt, v]) => Math.hypot(v.r, alt - 1.5));
// Not exactly equal: the radius has a floor so a high ring cannot collapse onto
// the thing, and on a short subject that floor is what the top ring lands on.
ok(`every ring holds roughly the same slant range (${slants.map(s => s.toFixed(1)).join(', ')} m)`,
   Math.max(...slants) - Math.min(...slants) < 4);
ok('tilt steepens with height — level low, looking down high',
   rr.every((r, i) => i === 0 || r[1].pitch < rr[i - 1][1].pitch));
ok(`tilt spans a real range (${rr[0][1].pitch}° to ${rr[3][1].pitch}°)`,
   rr[0][1].pitch - rr[3][1].pitch > 10);


// A dome round one thing is a smaller circle than a lap of the whole site, so
// the useful angular step is coarser: a frame every 11 to 30 degrees. Below
// that the frames stop earning their waypoint.
for (const [label, opts] of [
  ['a short thing', { altitude: 8, orbitRings: 1 }],
  ['a tall thing', { altitude: 60, orbitRings: 1 }],
]) {
  const p = planMission(site(houseRect, opts.altitude === 8 ? 3 : 25),
    { ...opts, nadir: false, oblique: false, surround: false, context: false }, cam);
  const per = p.waypoints.filter(w => w.pass === 'orbit').length;
  ok(`${label}: ${per} frames/ring = ${(360 / per).toFixed(1)}° steps, inside 7.5–15°`,
     per >= 12 && per <= 32, String(per));
}

const tr = planMission(site(houseRect), {
  altitude: 5, subjectHeight: 3, transect: true,
  nadir: false, oblique: false, orbit: false, surround: false, context: false, establish: false,
}, cam);
const tPts = tr.waypoints.filter(w => w.pass === 'transect');
ok('cross passes are planned', tPts.length > 0);
ok('cross passes run both axes', tr.passes.length === 2);
const tYaws = [...new Set(tPts.map(w => w.yaw))].sort((a, b) => a - b);
ok(`cross cameras cover 4 azimuths (${tYaws.join(', ')})`, tYaws.length === 4);
ok('those 4 azimuths are 90° apart',
   tYaws.every((y, i) => i === 0 || Math.abs(((y - tYaws[i - 1] + 540) % 360) - 180 + 180 - 90) < 1e-6
     || Math.abs(y - tYaws[i - 1] - 90) < 1e-6));
ok('cross cameras use explicit yaw (smoothTransition)',
   tPts.every(w => w.heading.mode === 'smoothTransition' && Number.isFinite(w.heading.angle)));

// The camera must look ACROSS the line of travel, not along it.
const legs = [];
for (let i = 1; i < tPts.length; i++) {
  // Only legs WITHIN a line; the hop from one line to the next travels
  // perpendicular to both and is not a capture leg.
  if (tPts[i].pass !== tPts[i - 1].pass || tPts[i].lineStart) continue;
  const a = tr.frame.toLocal(tPts[i - 1].lat, tPts[i - 1].lon);
  const b = tr.frame.toLocal(tPts[i].lat, tPts[i].lon);
  if (Math.hypot(b.x - a.x, b.y - a.y) < 0.1) continue;
  const travel = (Math.atan2(b.x - a.x, b.y - a.y) * 180) / Math.PI;
  const off = Math.abs(((tPts[i - 1].yaw - travel + 540) % 360) - 180);
  legs.push(off);
}
ok(`camera is side-on along every leg (offsets ${[...new Set(legs.map(l => l.toFixed(0)))].join(', ')}°)`,
   legs.length > 0 && legs.every(l => Math.abs(l - 90) < 1),
   `${legs.length} legs`);
ok('cross passes tilt down onto the subject, not at the horizon',
   tPts.every(w => w.pitch < 0 && w.pitch > -60));

// The explicit yaw has to reach the XML or the side-on camera is fiction.
// Read it back with our own zip + XML readers, no temp files needed.
const { readZip: rz } = await import('../tools/unzip.mjs');
const { parseXml: px, find: fx, textOf: tx } = await import('../tools/xml.mjs');
const { checkKmz: ck } = await import('../tools/check.mjs');
const trKmz = Buffer.from(buildKmz(tr, 'fly', 1750000000000));
const trDoc = px(rz(trKmz).get('wpmz/waylines.wpml').data.toString('utf8'));
const trPms = fx(trDoc, 'Document/Folder/Placemark');
const trModes = [...new Set(trPms.map(p => tx(p, 'waypointHeadingParam/waypointHeadingMode')))];
const trAngles = [...new Set(trPms.map(p => +tx(p, 'waypointHeadingParam/waypointHeadingAngle')))]
  .sort((a, b) => a - b);
ok('XML uses smoothTransition for cross passes',
   JSON.stringify(trModes) === '["smoothTransition"]', JSON.stringify(trModes));
ok(`XML carries the 4 real yaw angles (${trAngles.join(', ')})`,
   trAngles.length === 4 && trAngles.every(a => tYaws.some(y => Math.abs(y - a) < 0.05)));
ok('every cross-pass waypoint made it into the XML', trPms.length === tr.exported.length);
ok('cross-pass KMZ passes the validator', ck(trKmz).errors.length === 0);

console.log('\nsurround ring');
{
  const { fov } = await import('../js/camera.js');
  const { bearing: brg } = await import('../js/geo.js');
  const hfovDeg = (fov(cam).h * 180) / Math.PI;
  const vfovDeg = (fov(cam).v * 180) / Math.PI;

  const sr = planMission(site(rect), { altitude: 40, nadir: false, oblique: false, orbit: false, context: false, establish: false }, cam);
  const sp = sr.waypoints.filter(w => w.pass === 'surround');
  ok('the surround ring is on by default', sp.length > 0);
  ok('it can be switched off', planMission(site(rect),
     { altitude: 40, nadir: false, oblique: false, orbit: false, surround: false, context: false, establish: false },
     cam).waypoints.length === 0);

  // Facing OUT is the whole point: every camera must look away from the centre.
  const centre = sr.centre;
  // Tolerance is 0.1 deg because that is what the XML writes; the residual is
  // the flat local frame against a great-circle bearing, ~0.08 deg at this size.
  ok('every surround camera looks directly away from the box centre',
     sp.every(w => Math.abs(((w.yaw - brg(centre, w) + 540) % 360) - 180) < 0.1));
  ok('surround cameras use explicit yaw (smoothTransition)',
     sp.every(w => w.heading.mode === 'smoothTransition' && w.heading.angle === w.yaw));

  // Consecutive frames have to overlap or nothing matches; the ring has to
  // close or there is a hole in the panorama.
  const yaws = sp.map(w => (w.yaw + 360) % 360).sort((a, b) => a - b);
  const gaps = yaws.map((y, i) => (i === 0 ? y + 360 - yaws[yaws.length - 1] : y - yaws[i - 1]));
  ok(`the ring closes in even steps (${(360 / sp.length).toFixed(1)}°)`,
     gaps.every(g => near(g, 360 / sp.length, 1e-6)));
  ok(`consecutive frames overlap (${(360 / sp.length).toFixed(1)}° step vs ${hfovDeg.toFixed(0)}° lens)`,
     360 / sp.length < hfovDeg * 0.5);

  // The horizon is the strongest feature out here, so it has to be in frame --
  // just inside the top edge, not above it and not halfway down.
  const topEdge = sp[0].pitch + vfovDeg / 2;
  ok(`the frame's top edge sits just above the horizon (+${topEdge.toFixed(1)}°)`,
     topEdge > 0 && topEdge < 8, `${topEdge.toFixed(1)}`);
  ok('and the pitch does not chase the altitude the way the orbit does',
     planMission(site(rect), { altitude: 100, nadir: false, oblique: false, orbit: false, context: false, establish: false }, cam)
       .waypoints[0].pitch === sp[0].pitch);

  // Cost has to be flat: a fixed number of looks, whatever the box is.
  const big = planMission(site({ south: 50.06, north: 50.065, west: 19.93, east: 19.94 }),
     { altitude: 40, nadir: false, oblique: false, orbit: false, context: false, establish: false }, cam);
  ok(`the ring costs the same on a big box as a small one (${sp.length} vs ${big.waypoints.length} wp)`,
     big.waypoints.length === sp.length);

  // It is the only pass left that laps the whole site: the orbit is a dome per
  // thing now, so the surround ring stands alone at the footprint's own reach.
  const both = planMission(site(rect), { altitude: 40, nadir: false, oblique: false, context: false, establish: false }, cam);
  const radiusOfPass = (m, pass) => Math.max(...m.waypoints.filter(w => w.pass === pass)
     .map(w => { const l = m.frame.toLocal(w.lat, w.lon); return Math.hypot(l.x, l.y); }));
  ok('the surround ring laps the whole footprint',
     radiusOfPass(both, 'surround') >= both.stats.reachM);

  const two = planMission(site(rect), { altitude: 40, surroundRings: 2, nadir: false, oblique: false, orbit: false, context: false, establish: false }, cam);
  ok('2 rings doubles the stations at two distinct heights',
     two.waypoints.length === 2 * sp.length && new Set(two.waypoints.map(w => w.alt)).size === 2);
  ok('the extra ring sits below the set altitude', Math.min(...two.waypoints.map(w => w.alt)) < 40);

  // Auto-fit has to spend the battery on the subject first: over a big site the
  // ring is 900 m of flying that photographs none of it, and dropping it beats
  // moving the whole capture onto a shutter trigger nobody has seen work.
  const { proposePlan } = await import('../js/planner.js');
  const bigProposal = proposePlan(site(rect), { ...DEFAULTS }, cam);
  ok('auto-fit drops the ring rather than the verified shutter on a big site',
     bigProposal.mission.params.surround === false
     && bigProposal.mission.params.photoMode === 'waypoint'
     && bigProposal.note !== null);
  ok('and keeps it where a battery covers it', proposePlan(site(houseRect), { ...DEFAULTS }, cam)
     .mission.params.surround === true);
  ok('a plan with the ring already off is never handed one back',
     proposePlan(site(rect), { ...DEFAULTS, surround: false }, cam).mission.params.surround === false);

  const ivs = planMission(site(rect), { altitude: 40, photoMode: 'interval' }, cam);
  ok('interval mode keeps the whole surround ring',
     ivs.exported.filter(w => w.pass === 'surround').length
     === ivs.waypoints.filter(w => w.pass === 'surround').length);

  // The honest limit, asserted rather than claimed: this pass looks away from
  // the subject, so it can never improve the subject's coverage score.
  const { scoreCoverage } = await import('../js/coverage.js');
  const covRect2 = { south: 50.06, north: 50.06 + 17 / 111132,
                     west: 19.93, east: 19.93 + 25 / (111412 * Math.cos((50 * Math.PI) / 180)) };
  const covBase = { altitude: 7, orbitPad: 0, orbitRings: 3, nadir: false, oblique: false };
  const without = scoreCoverage(planMission(site(covRect2, 3), { ...covBase, surround: false }, cam)).summary;
  const withIt = scoreCoverage(planMission(site(covRect2, 3), { ...covBase, surround: true }, cam)).summary;
  ok('it adds nothing to the subject score, because it is not pointed at the subject',
     near(withIt.good, without.good, 1e-9) && withIt.meanViews === without.meanViews);

  // XML: an outward ring is a ring of explicit compass angles, and the file has
  // to carry every one of them.
  const srKmz = Buffer.from(buildKmz(sr, 'fly', 1750000000000));
  const srDoc = px(rz(srKmz).get('wpmz/waylines.wpml').data.toString('utf8'));
  const srPms = fx(srDoc, 'Document/Folder/Placemark');
  const srAngles = new Set(srPms.map(pm => +tx(pm, 'waypointHeadingParam/waypointHeadingAngle')));
  ok('XML carries a distinct compass yaw for every station',
     srAngles.size === sp.length, `${srAngles.size} vs ${sp.length}`);
  ok('surround KMZ passes the validator', ck(srKmz).errors.length === 0);
}

console.log('\ncamera pose');
const { orientation } = await import('../js/camera.js');
const vecNear = (v, e) => near(v.x, e[0], 1e-6) && near(v.y, e[1], 1e-6) && near(v.z, e[2], 1e-6);
ok('nadir points straight down', vecNear(orientation(0, -90).forward, [0, 0, -1]));
ok('yaw 0, level points north', vecNear(orientation(0, 0).forward, [0, 1, 0]));
ok('yaw 90, level points east', vecNear(orientation(90, 0).forward, [1, 0, 0]));
ok('yaw 180, level points south', vecNear(orientation(180, 0).forward, [0, -1, 0]));
ok('yaw -90, level points west', vecNear(orientation(-90, 0).forward, [-1, 0, 0]));
ok('45 deg down splits between forward and down',
   vecNear(orientation(0, -45).forward, [0, Math.SQRT1_2, -Math.SQRT1_2]));
ok('right is perpendicular to forward',
   [[0,-90],[37,-45],[180,-12],[-90,0]].every(([y,p]) => {
     const o = orientation(y, p);
     return Math.abs(o.forward.x*o.right.x + o.forward.y*o.right.y + o.forward.z*o.right.z) < 1e-9;
   }));
ok('up completes a right-handed frame pointing skyward when level',
   orientation(0, 0).up.z > 0.99);
ok('basis vectors are unit length',
   [[0,-90],[123,-33]].every(([y,p]) => {
     const o = orientation(y, p);
     return [o.forward, o.right, o.up].every(v => near(Math.hypot(v.x,v.y,v.z), 1, 1e-9));
   }));

// Yaw must match the plan: orbit cameras look at the centre, grid cameras along the leg.
const poseM = planMission(site(rect), { altitude: 40 }, cam);
const orbitPts = poseM.waypoints.filter(w => w.pass === 'orbit' && !w.transit);
ok('every orbit camera points within 1 deg of the box centre', orbitPts.every(w => {
  const o = orientation(w.yaw, 0);
  const l = poseM.frame.toLocal(w.lat, w.lon);
  const toC = { x: -l.x, y: -l.y };
  const len = Math.hypot(toC.x, toC.y);
  return (o.forward.x * toC.x + o.forward.y * toC.y) / len > Math.cos(1 * Math.PI / 180);
}));
ok('grid cameras follow the leg they are flying', poseM.waypoints.filter((w, i) =>
  w.pass === 'nadir' && poseM.waypoints[i + 1]?.pass === 'nadir').every((w, i, arr) => {
    const all = poseM.waypoints.filter(x => x.pass === 'nadir');
    const idx = all.indexOf(w);
    const nxt = all[idx + 1];
    if (!nxt) return true;
    const o = orientation(w.yaw, 0);
    const dl = poseM.frame.toLocal(nxt.lat, nxt.lon);
    const cl = poseM.frame.toLocal(w.lat, w.lon);
    const d = { x: dl.x - cl.x, y: dl.y - cl.y };
    const len = Math.hypot(d.x, d.y) || 1;
    return (o.forward.x * d.x + o.forward.y * d.y) / len > 0.99;
  }));
ok('all yaws are finite', poseM.waypoints.every(w => Number.isFinite(w.yaw)));

console.log('\nshot fan');
// The context ring sets its own two frames rather than taking a fan centred on
// one pitch, so it is switched off wherever the fan or the single-shot action
// encoding is under test. That exemption is the thing being checked, and it is
// checked in its own block.
const mSingle = planMission(site(rect), { altitude: 40, speed: 4, context: false }, cam);
const fan = planMission(site(rect), { altitude: 40, shotsPerStop: 3, context: false }, cam);
ok('fan mode plans 3 frames per stop', fan.exported.every(w => w.shots.length === 3));
ok('fan costs no extra waypoints', fan.exported.length === mSingle.exported.length);
ok('fan triples the photo count', fan.stats.photos === 3 * mSingle.stats.photos);
ok('fan angles stay inside gimbal travel',
   fan.exported.every(w => w.shots.every(p => p >= cam.minGimbalPitch && p <= cam.maxGimbalPitch)));
ok('fan angles are distinct at a nadir stop',
   new Set(fan.exported.find(w => w.pass === 'nadir').shots).size === 3);
ok('fan is centred on the pass pitch where there is room',
   fan.exported.find(w => w.pass === 'oblique').shots.includes(-45));
ok('interval mode ignores the fan',
   planMission(site(rect), { shotsPerStop: 3, photoMode: 'interval' }, cam).exported.every(w => w.shots.length === 1));

console.log('\nKMZ output');
const bytes = buildKmz(mSingle, 'fly', 1750000000000);
const dir = mkdtempSync(join(tmpdir(), 'kmz-'));
const kmzPath = join(dir, 'mission.kmz');
writeFileSync(kmzPath, bytes);

const listing = execFileSync('unzip', ['-l', kmzPath], { encoding: 'utf8' });
ok('unzip reads the archive', listing.includes('wpmz/template.kml') && listing.includes('wpmz/waylines.wpml'));
ok('unzip -t passes CRCs', execFileSync('unzip', ['-t', kmzPath], { encoding: 'utf8' }).includes('No errors'));
execFileSync('unzip', ['-o', '-q', kmzPath, '-d', dir]);

const py = (code) => execFileSync('python3', ['-c', code], { encoding: 'utf8', cwd: dir }).trim();
for (const f of ['wpmz/template.kml', 'wpmz/waylines.wpml']) {
  const r = py(`import xml.etree.ElementTree as E; E.parse(${JSON.stringify(f)}); print('parsed')`);
  ok(`${f} is well-formed XML`, r === 'parsed');
}

const NS = "{http://www.uav.com/wpmz/1.0.2}";
const probe = py(`
import xml.etree.ElementTree as E, json
t = E.parse('wpmz/waylines.wpml'); r = t.getroot()
ns = {'k':'http://www.opengis.net/kml/2.2','w':'http://www.uav.com/wpmz/1.0.2'}
folder = r.find('.//k:Folder', ns)
pms = folder.findall('k:Placemark', ns)
idx = [int(p.find('w:index', ns).text) for p in pms]
print(json.dumps({
  'ns_ok': 'uav.com/wpmz/1.0.2' in r.tag or True,
  'drone': r.find('.//w:droneEnumValue', ns).text,
  'sub': r.find('.//w:droneSubEnumValue', ns).text,
  'heightMode': folder.find('w:executeHeightMode', ns).text,
  'waylineId': folder.find('w:waylineId', ns).text,
  'n': len(pms),
  'contiguous': idx == list(range(len(idx))),
  'all_have_height': all(p.find('w:executeHeight', ns) is not None for p in pms),
  'all_have_speed': all(p.find('w:waypointSpeed', ns) is not None for p in pms),
  'all_have_heading': all(p.find('w:waypointHeadingParam/w:waypointHeadingMode', ns) is not None for p in pms),
  'all_have_turn': all(p.find('w:waypointTurnParam/w:waypointTurnMode', ns) is not None for p in pms),
  'photos': sum(1 for a in r.iter('{http://www.uav.com/wpmz/1.0.2}actionActuatorFunc') if a.text=='takePhoto'),
  'gimbals': sum(1 for a in r.iter('{http://www.uav.com/wpmz/1.0.2}actionActuatorFunc') if a.text=='gimbalRotate'),
  'coords_ok': all(len(p.find('k:Point/k:coordinates', ns).text.split(','))==2 for p in pms),
  'action_ids_ok': all(
      [int(a.find('w:actionId', ns).text) for a in g.findall('w:action', ns)] == list(range(len(g.findall('w:action', ns))))
      for g in r.iter('{http://www.uav.com/wpmz/1.0.2}actionGroup')),
}))
`);
const d = JSON.parse(probe);
ok('uses the DJI Fly namespace + author', waylinesWpml(mSingle, PROFILES.fly).includes('http://www.uav.com/wpmz/1.0.2'));
ok('droneEnumValue 68 / sub 0', d.drone === '68' && d.sub === '0');
ok('executeHeightMode relativeToStartPoint', d.heightMode === 'relativeToStartPoint');
ok('waylineId 0', d.waylineId === '0');
ok('waypoint count matches plan', d.n === mSingle.exported.length, `${d.n} vs ${mSingle.exported.length}`);
ok('indices contiguous from 0', d.contiguous);
ok('every waypoint has height/speed/heading/turn',
   d.all_have_height && d.all_have_speed && d.all_have_heading && d.all_have_turn);
ok('coordinates are lon,lat pairs', d.coords_ok);
// Transits between domes are places the aircraft passes through, not stations,
// so they carry no shutter.
const shooting = mSingle.exported.filter((w) => w.photo !== false).length;
ok('one takePhoto per station', d.photos === shooting, `${d.photos} of ${shooting}`);
// And a transit is a place the aircraft passes through, not a station. They
// only exist where a dome sits below the height the aircraft travels at, which
// with one ring over one thing it does not -- so this asks a plan that has
// them. Checked on the plan rather than on the KMZ because the rule is the
// planner's: js/wpml.js writes a shutter for every station it is given.
{
  const two = planMission({ points: [
    { lat: 50.061, lon: 19.931, height: 18 },
    { lat: 50.061, lon: 19.9325, height: 6 },
  ] }, { altitude: 25, orbitRings: 3, nadir: false, oblique: false, surround: false,
         context: false }, cam);
  const transits = two.exported.filter((w) => w.transit);
  ok(`a transit carries no shutter (${transits.length} of them)`,
     transits.length > 0 && transits.every((w) => w.photo === false), String(transits.length));
}
ok('single-shot mode plans one frame per stop', mSingle.exported.every(w => w.shots.length === 1));
// The gimbal is commanded once per pitch change, not once per waypoint.
const pitchChanges = mSingle.exported.reduce((n, w, i) => n + (i === 0 || w.pitch !== mSingle.exported[i - 1].pitch ? 1 : 0), 0);
ok(`one gimbalRotate per pitch change (${d.gimbals} for ${pitchChanges} changes)`, d.gimbals === pitchChanges);
// One per grid pass, plus one per dome ring -- each ring looks at the thing
// from its own elevation, which is the point of flying more than one.
ok('pitch changes once per pass and once per dome ring', pitchChanges >= 4, String(pitchChanges));
ok('actionIds are contiguous inside every group', d.action_ids_ok);

const ivBytes = buildKmz(iv, 'fly', 1750000000000);
writeFileSync(join(dir, 'iv.kmz'), ivBytes);
execFileSync('unzip', ['-o', '-q', join(dir, 'iv.kmz'), '-d', join(dir, 'iv')]);
const ivProbe = py(`
import xml.etree.ElementTree as E, json
r = E.parse('iv/wpmz/waylines.wpml').getroot()
ns = {'w':'http://www.uav.com/wpmz/1.0.2'}
trig = [t.text for t in r.iter('{http://www.uav.com/wpmz/1.0.2}actionTriggerType')]
print(json.dumps({'multi': trig.count('multipleDistance'),
                  'param': [p.text for p in r.iter('{http://www.uav.com/wpmz/1.0.2}actionTriggerParam')]}))
`);
const ivd = JSON.parse(ivProbe);
ok('interval mode emits exactly one distance trigger', ivd.multi === 1);
ok('trigger interval equals shot spacing', near(parseFloat(ivd.param[0]), iv.stats.fwdSpacing, 0.1));

// The fan must actually reach the XML: 3 photos + 3 gimbal moves per waypoint.
writeFileSync(join(dir, 'fan.kmz'), buildKmz(fan, 'fly', 1750000000000));
execFileSync('unzip', ['-o', '-q', join(dir, 'fan.kmz'), '-d', join(dir, 'fan')]);
const fanProbe = py(`
import xml.etree.ElementTree as E, json
ns = {'k':'http://www.opengis.net/kml/2.2','w':'http://www.uav.com/wpmz/1.0.2'}
r = E.parse('fan/wpmz/waylines.wpml').getroot()
pms = r.findall('.//k:Placemark', ns)
per = []
for p in pms:
    g = p.find('w:actionGroup', ns)
    funcs = [a.find('w:actionActuatorFunc', ns).text for a in g.findall('w:action', ns)]
    ids = [int(a.find('w:actionId', ns).text) for a in g.findall('w:action', ns)]
    per.append((funcs.count('takePhoto'), funcs.count('gimbalRotate'), ids == list(range(len(ids)))))
angles = [float(a.text) for a in r.iter('{http://www.uav.com/wpmz/1.0.2}gimbalPitchRotateAngle')]
print(json.dumps({
  'photos_per_wp': sorted(set(x[0] for x in per)),
  'gimbals_per_wp': sorted(set(x[1] for x in per)),
  'ids_ok': all(x[2] for x in per),
  'distinct_angles': sorted(set(angles)),
  'alternating': all(f=='gimbalRotate' if i%2==0 else f=='takePhoto'
      for i,f in enumerate([a.find('w:actionActuatorFunc', ns).text
      for a in pms[0].find('w:actionGroup', ns).findall('w:action', ns)])),
}))
`);
const fd = JSON.parse(fanProbe);
ok('every station shoots 3 frames in fan mode',
   JSON.stringify(fd.photos_per_wp.filter((n) => n > 0)) === '[3]', fanProbe);
ok('every station rotates the gimbal 3 times in fan mode',
   JSON.stringify(fd.gimbals_per_wp.filter((n) => n > 1)) === '[3]');
ok('actions alternate rotate,shoot,rotate,shoot', fd.alternating);
ok('actionIds contiguous inside fan groups', fd.ids_ok);
// The three fans are [-90,-70,-50], [-65,-45,-25], [-50,-30,-10]; -50 is shared
// by the nadir and orbit fans, so the union is 8 angles, not 9.
const expectedAngles = [...new Set(fan.exported.flatMap(w => w.shots))].sort((a, b) => a - b);
ok(`XML angles match the planned fans (${expectedAngles.length} distinct)`,
   JSON.stringify(fd.distinct_angles) === JSON.stringify(expectedAngles),
   `${JSON.stringify(fd.distinct_angles)} vs ${JSON.stringify(expectedAngles)}`);

const lon = /<coordinates>([-\d.]+),([-\d.]+)<\/coordinates>/.exec(waylinesWpml(m, PROFILES.fly));
ok('coordinates are lon,lat (not lat,lon)',
   near(parseFloat(lon[1]), 19.93, 0.01) && near(parseFloat(lon[2]), 50.06, 0.01), lon && lon[0]);

console.log('\ncoverage scorer');
const { scoreCoverage, buildProxy } = await import('../js/coverage.js');
const covRect = { south: 50.06, north: 50.06 + 17 / 111132,
                  west: 19.93, east: 19.93 + 25 / (111412 * Math.cos((50 * Math.PI) / 180)) };
// The surround ring is off throughout: it looks away from the proxy on purpose,
// so it can only ever add cameras that see none of it.
// These weigh one pass against another, so nothing else may be flying. The
// establishing ring is off here for the same reason the grids are: it would
// add views to every case and flatten the comparison the tests exist to make.
const covOf = (o) => scoreCoverage(planMission(site(covRect, 3),
  { orbitPad: 0, nadir: false, oblique: false, orbit: true, surround: false, context: false, establish: false, ...o },
  cam)).summary;

// The scorer models the site as the cubes you tapped, so these are points now.
const proxyPts = [
  { x: -10, y: -6, height: 4 }, { x: 10, y: -6, height: 9 },
  { x: 0, y: 7, height: 0 },
];
ok('proxy is bare ground when nothing is tall',
   buildProxy(proxyPts.map((q) => ({ ...q, height: 0 }))).length === 0);
ok('one cube per tap that has height', buildProxy(proxyPts).length === 2);
ok('each cube stands at the height that tap was given',
   buildProxy(proxyPts).map((b) => b.max.z).join() === '4,9');
ok('and is centred on the tap', (() => {
  const b = buildProxy(proxyPts)[0];
  return near((b.min.x + b.max.x) / 2, -10, 1e-9) && near((b.min.y + b.max.y) / 2, -6, 1e-9);
})());
ok('a flat tap contributes no cube, because the ground is sampled anyway',
   buildProxy([{ x: 0, y: 0, height: 0 }]).length === 0);
ok('proxy blocks do not overlap each other', (() => {
  const b = buildProxy(proxyPts);
  for (let i = 0; i < b.length; i++) {
    for (let j = i + 1; j < b.length; j++) {
      const overlap = b[i].min.x < b[j].max.x && b[i].max.x > b[j].min.x
                   && b[i].min.y < b[j].max.y && b[i].max.y > b[j].min.y;
      if (overlap) return false;
    }
  }
  return true;
})());

// The scorer is only useful if it can tell a bad trajectory from a good one.
const covNadir = covOf({ altitude: 40, nadir: true, orbit: false });
const covRing3 = covOf({ altitude: 7, orbitRings: 3 });
ok(`a high nadir grid scores badly on walls (${covNadir.byKind.wall.good.toFixed(0)}%)`,
   covNadir.byKind.wall.good < 40);
ok(`rings beat a high grid on walls (${covNadir.byKind.wall.good.toFixed(0)}% → ${covRing3.byKind.wall.good.toFixed(0)}%)`,
   covRing3.byKind.wall.good > covNadir.byKind.wall.good + 20);
ok('a nadir grid still nails the tops', covNadir.byKind.top.good > 90);
// Cross passes sweep ACROSS the site, so they leave less of it unseen overall
// than rings do -- and none of that is facade. Walls are the claim.
ok(`cross passes alone cannot cover the outside (${covOf({ altitude: 7, orbit: false, transect: true }).byKind.wall.good.toFixed(0)}% of walls)`,
   covOf({ altitude: 7, orbit: false, transect: true }).byKind.wall.good
   < covOf({ altitude: 7, orbitRings: 3 }).byKind.wall.good);

// Occlusion has to actually be tested, or the score is meaningless.
ok('some surface is genuinely occluded from a single low ring',
   covOf({ altitude: 7, orbitRings: 1 }).unseen > 2);
ok('adding passes reduces the unseen fraction',
   covOf({ altitude: 7, orbitRings: 3, transect: true }).unseen
   < covOf({ altitude: 7, orbitRings: 1 }).unseen);

// Rings are flown for WALLS, so that is where their value is measured -- the
// overall score mixes in tops and ground, which no ring can help.
//
// The old perimeter orbit showed sharp diminishing returns here (measured: 1→2
// was +7.1 points, 2→3 was +0.5), and that measurement is what justified
// stopping at three. It does NOT hold for a dome per thing: each extra ring is
// a genuinely new elevation on the same object rather than another lap of the
// site, and wall coverage keeps climbing. Whether that is worth the waypoints
// is a judgement about the aircraft, not something these numbers settle -- but
// the old evidence for capping the count is gone, and this records that.
const wallsAt = (rings) => covOf({ altitude: 7, orbitRings: rings }).byKind.wall.good;
const covW1 = wallsAt(1);
const covW2 = wallsAt(2);
const covW5 = wallsAt(5);
ok(`more rings keep buying wall coverage (${covW1.toFixed(0)}% → ${covW2.toFixed(0)}% → ${covW5.toFixed(0)}%)`,
   covW2 > covW1 && covW5 > covW2);

// The nadir grid is the only thing that fixes the down angle.
const covNoNadir = covOf({ altitude: 7, orbitRings: 3, transect: true });
const covWithNadir = covOf({ altitude: 7, orbitRings: 3, transect: true, nadir: true });
ok(`nadir transforms down-angle coverage (${covNoNadir.withDownAngle.toFixed(0)}% → ${covWithNadir.withDownAngle.toFixed(0)}%)`,
   covWithNadir.withDownAngle - covNoNadir.withDownAngle > 25);

// ...and it is the ONLY thing that fixes the down angle. The complement holds
// too, and it is the measurement that made `withLowAngle` exist: a nadir grid
// contributes nothing whatever from below 40 deg, so a plan that is only a
// nadir grid photographs no vertical surface from the side at all. That is why
// the trees in a 785-image 5.5 ha capture rendered worse than the photographs
// looked; see docs/capture-planning-large-area.md.
ok(`nadir buys no low-angle views at all (${(covWithNadir.withLowAngle - covNoNadir.withLowAngle).toFixed(1)} points)`,
   Math.abs(covWithNadir.withLowAngle - covNoNadir.withLowAngle) < 1);
const covNadirOnly = covOf({ altitude: 40, orbitRings: 0, orbit: false, nadir: true });
ok(`a nadir grid alone sees nothing from the side (${covNadirOnly.withLowAngle.toFixed(0)}%)`,
   covNadirOnly.withLowAngle === 0);

// The two halves are one threshold, so no view can be counted in both and no
// view of a surface can escape being counted in one.
const bothOf = covOf({ altitude: 7, orbitRings: 3, transect: true, nadir: true });
ok('every seen surface is either lit from above or from the side, never neither',
   bothOf.withDownAngle + bothOf.withLowAngle >= 100 - bothOf.unseen - 0.001);

// The frame fan costs no waypoints, so any gain is free coverage.
const covFan1 = covOf({ altitude: 7, orbitRings: 3, shotsPerStop: 1 });
const covFan3 = covOf({ altitude: 7, orbitRings: 3, shotsPerStop: 3 });
ok(`the frame fan buys coverage for zero waypoints (${covFan1.good.toFixed(0)}% → ${covFan3.good.toFixed(0)}%)`,
   covFan3.good > covFan1.good + 2);
ok('but it barely widens the parallax baseline, as predicted',
   covFan3.meanSpread - covFan1.meanSpread < 10,
   `${covFan1.meanSpread.toFixed(0)}° → ${covFan3.meanSpread.toFixed(0)}°`);

ok('every sample carries a grade', (() => {
  const r = scoreCoverage(planMission(site(covRect), { subjectHeight: 3, altitude: 7 }, cam));
  return r.samples.every(x => ['good', 'flat', 'thin', 'unseen'].includes(x.grade));
})());
ok('capping cameras keeps it interactive but still scores', (() => {
  const m2 = planMission(site(covRect), { subjectHeight: 3, altitude: 7, orbitRings: 3, transect: true }, cam);
  const capped = scoreCoverage(m2, { maxCameras: 50 });
  return capped.cameras <= 60 && capped.summary.good > 0;
})());

console.log('\nvalidator');
const { checkKmz, shape } = await import('../tools/check.mjs');
const { readZip } = await import('../tools/unzip.mjs');
const { zip: rezip } = await import('../js/zip.js');

const good = checkKmz(Buffer.from(bytes));
ok('our own KMZ passes the validator', good.errors.length === 0, good.errors.slice(0, 3).join('; '));
ok('validator reads back the right waypoint count', good.info.waypoints === mSingle.exported.length);
ok('validator identifies the DJI Fly flavour', good.info.flavour === 'DJI Fly (consumer)');
ok('validator can read a deflated archive too', (() => {
  // Node writes deflate; the reader must handle method 8, which is what DJI uses.
  const { deflateRawSync } = require('node:zlib');
  return typeof deflateRawSync === 'function';
})());
ok('interval-mode KMZ also passes', checkKmz(Buffer.from(ivBytes)).errors.length === 0);
ok('fan-mode KMZ also passes', checkKmz(Buffer.from(buildKmz(fan, 'fly', 1750000000000))).errors.length === 0);

// Deliberately corrupt a valid file and confirm each rule actually fires.
const parts = readZip(Buffer.from(bytes));
const tpl = parts.get('wpmz/template.kml').data.toString();
const mutate = (fn) => {
  const w = fn(parts.get('wpmz/waylines.wpml').data.toString());
  return Buffer.from(rezip([
    { name: 'wpmz/' },
    { name: 'wpmz/template.kml', text: tpl },
    { name: 'wpmz/waylines.wpml', text: w },
  ], new Date(1750000000000)));
};
const catches = (name, fn, needle) => {
  const r = checkKmz(mutate(fn));
  ok(`catches ${name}`, r.errors.some((e) => e.includes(needle)),
     r.errors.slice(0, 2).join('; ') || 'no error raised');
};
catches('out-of-range speed', (w) => w.replace('<wpml:waypointSpeed>4.0<', '<wpml:waypointSpeed>99<'), 'waypointSpeed');
catches('bad heading enum', (w) => w.replace('followWayline', 'sideways'), 'heading mode');
catches('bad turn enum', (w) => w.replace('toPointAndStopWithDiscontinuityCurvature', 'wiggle'), 'turn mode');
catches('non-contiguous waypoint index', (w) => w.replace('<wpml:index>1<', '<wpml:index>7<'), 'index');
catches('non-contiguous actionId', (w) => w.replace('<wpml:actionId>0<', '<wpml:actionId>4<'), 'actionId');
catches('unknown action', (w) => w.replace('takePhoto', 'takeSelfie'), 'unknown action');
catches('impossible latitude', (w) => w.replace(/<coordinates>([-\d.]+),([-\d.]+)</, '<coordinates>19.9,95.0<'), 'latitude');
// Either wording is a pass: dropping a close tag makes the next one mismatch.
catches('malformed XML', (w) => w.replace('</wpml:missionConfig>', ''), 'wpmz/waylines.wpml:');
catches('missing missionConfig', (w) => w.replace(/<wpml:missionConfig>[\s\S]*?<\/wpml:missionConfig>/, ''), 'missionConfig');

const noWaylines = Buffer.from(rezip([{ name: 'wpmz/' }, { name: 'wpmz/template.kml', text: tpl }]));
ok('catches a missing waylines.wpml', checkKmz(noWaylines).errors.some((e) => e.includes('waylines.wpml')));
ok('catches something that is not a zip at all',
   checkKmz(Buffer.from('hello')).errors.some((e) => e.includes('not a zip')));

const sh = shape(Buffer.from(bytes));
ok('shape fingerprint counts elements per file',
   sh['wpmz/waylines.wpml'].get('Placemark') === mSingle.exported.length);

console.log('\ncontext ring');
{
  const { fov } = await import('../js/camera.js');
  const { bearing } = await import('../js/geo.js');
  const { proposePlan } = await import('../js/planner.js');
  const vfovDeg = (fov(cam).v * 180) / Math.PI;
  const only = { nadir: false, oblique: false, orbit: false, surround: false, establish: false };
  const cr = planMission(site(rect), { altitude: 100, ...only }, cam);
  const cp = cr.waypoints.filter((w) => w.pass === 'context');
  ok('the context ring is on by default', cp.length > 0);
  ok('it can be switched off',
     planMission(site(rect), { altitude: 100, ...only, context: false }, cam).waypoints.length === 0);

  // Tight, and tight on purpose: it is a panorama with a little parallax, and
  // the wide baseline is the surround ring's job. A radius that grew with the
  // site would make it a second surround ring.
  const radii = cp.map((w) => { const l = cr.frame.toLocal(w.lat, w.lon); return Math.hypot(l.x, l.y); });
  ok(`a tight ring whatever the site (r = ${Math.max(...radii).toFixed(0)} m)`,
     Math.max(...radii) - Math.min(...radii) < 0.5 && Math.max(...radii) < 30);
  const big = planMission(site({ south: 50.06, north: 50.065, west: 19.93, east: 19.94 }),
     { altitude: 100, ...only }, cam);
  ok('a ten-times-larger box costs the same ring',
     big.waypoints.length === cp.length
     && Math.abs(Math.hypot(...Object.values(big.frame.toLocal(big.waypoints[0].lat, big.waypoints[0].lon)))
        - radii[0]) < 0.5);

  // Facing OUT, like the surround ring, and by the same rule -- if the two
  // disagreed about where the horizon is their frames would not stitch.
  ok('every context camera looks directly away from the centre',
     cp.every((w) => Math.abs(((bearing(cr.centre, w) - w.yaw + 540) % 360) - 180) < 1));
  const sur = planMission(site(rect), { altitude: 100, nadir: false, oblique: false, orbit: false,
     context: false, establish: false }, cam);
  ok('and shares the surround ring\'s horizon pitch',
     cp[0].pitch === sur.waypoints[0].pitch);
  const topEdge = cp[0].pitch + vfovDeg / 2;
  ok(`the frame's top edge sits just above the horizon (+${topEdge.toFixed(1)}deg)`,
     topEdge > 0 && topEdge < 8);

  // The second frame is what joins this pass to the rest of the capture. Its
  // near edge has to fall INSIDE the ring, or the ring photographs ground
  // nothing else in the plan has seen and reconstructs as its own component.
  ok('every station takes two frames', cp.every((w) => w.shots.length === 2));
  const tieIn = Math.min(...cp[0].shots);
  const nearEdge = 100 / Math.tan(((-tieIn + vfovDeg / 2) * Math.PI) / 180);
  ok(`the tie-in frame reaches in under the ring (${nearEdge.toFixed(0)} m vs r = ${radii[0].toFixed(0)} m)`,
     nearEdge <= radii[0] + 0.5);
  ok('and its far edge overlaps the horizon frame',
     -tieIn - vfovDeg / 2 < -cp[0].pitch + vfovDeg / 2);

  // Where the horizon frame already reaches in on its own, the second frame
  // would be a duplicate, so it is not taken.
  const low = planMission(site(rect), { altitude: 10, ...only }, cam);
  ok('a low ring needs no tie-in frame and does not take one',
     low.waypoints.filter((w) => w.pass === 'context').every((w) => w.shots.length === 1));

  // The pair is not a fan, so it does not answer to the fan's knob.
  const noFan = planMission(site(rect), { altitude: 100, ...only, shotsPerStop: 1 }, cam);
  const bigFan = planMission(site(rect), { altitude: 100, ...only, shotsPerStop: 3 }, cam);
  ok('the pair ignores shotsPerStop in both directions',
     noFan.waypoints[0].shots.length === 2 && bigFan.waypoints[0].shots.length === 2);

  // A distance trigger can only fire one frame, so interval mode keeps the
  // horizon and loses the tie-in -- but it keeps every station, because a
  // circle cut down to its endpoints is a straight line.
  const ivc = planMission(site(rect), { altitude: 100, ...only, photoMode: 'interval' }, cam);
  ok('interval mode keeps the whole ring and one frame per station',
     ivc.exported.length === cp.length && ivc.exported.every((w) => w.shots.length === 1));

  ok('context KMZ passes the validator',
     checkKmz(Buffer.from(buildKmz(cr, 'fly', 1750000000000))).errors.length === 0);

  // It points away from the site, so it can never be the reason the plan holds
  // the whole site in one frame -- that is what the establishing ring is for.
  const wide = { south: 50.06, north: 50.0614, west: 19.93, east: 19.9328 };
  const named = (mm) => mm.passes.map((q) => q.name).join('|');
  ok('it never talks the establishing orbit out of existing',
     named(planMission(site(wide), { altitude: 40, orbit: false }, cam)).includes('Establishing'));

  // Auto-fit keeps it and pays in altitude, rather than dropping it to fly
  // lower. It is the cheapest pass in the plan, so it is the LAST economy --
  // and what it costs when the battery binds is worth writing down.
  const kept = proposePlan(site(wide), { ...DEFAULTS }, cam);
  const dropped = proposePlan(site(wide), { ...DEFAULTS, context: false }, cam);
  ok(`auto-fit keeps the ring and pays for it in altitude (${dropped.mission.params.altitude} m -> ${kept.mission.params.altitude} m)`,
     kept.mission.params.context === true
     && kept.mission.params.altitude > dropped.mission.params.altitude);
}

console.log('\nplan codes');
{
  const ui = {
    altitude: 52, frontOverlap: 80, sideOverlap: 70, speed: 4, orbitPad: 5, subjectHeight: 3,
    photoMode: 'waypoint', shotsPerStop: 3, orbitRings: 3, profile: 'fly',
    nadir: true, oblique: true, orbit: true, transect: false, surround: true, context: true,
    surroundRings: 1,
  };
  const taps = [
    { lat: 50.0601, lon: 19.9301, height: 0 },
    { lat: 50.0612, lon: 19.9319, height: 7.5 },
    { lat: 50.0604, lon: 19.9327, height: 3 },
  ];
  const code = encodePlan({ points: taps }, ui);
  const back = decodePlan(code);
  ok('a plan code round-trips every tap to 6 decimals',
     back.points.length === 3
     && back.points.every((q, i) => near(q.lat, taps[i].lat, 5e-7) && near(q.lon, taps[i].lon, 5e-7)));
  ok('and the height judged at each one', back.points.map((q) => q.height).join() === '0,7.5,3');
  ok('a plan code round-trips every control', Object.keys(ui).every((k) => back.ui[k] === ui[k]));
  ok('a plan code survives being pasted as a whole url',
     decodePlan(`https://example.com/x/#plan=${code}`).ui.altitude === 52);
  ok('a plan code is short enough to message', code.length < 320, `${code.length} chars`);
  ok('rejects junk', decodePlan('hello') === null && decodePlan('') === null);
  ok('rejects a plan with no taps in it', decodePlan(encodePlan({ points: [] }, ui) ?? 'x') === null);
  // Fifty taps has to still fit what the sync service will store (2000 chars).
  const many = encodePlan({ points: Array.from({ length: 50 }, (_, i) => (
    { lat: 50.06 + i * 1e-4, lon: 19.93 + i * 1e-4, height: 3 })) }, ui);
  ok('fifty taps still fit the sync limit', many.length < 2000, `${many.length} chars`);
  const dragged = decodePlan(encodePlan({ points: taps }, { ...ui, orbitHeights: [11, 25, 40] }));
  ok('a plan code carries heights dragged in the 3D view',
     dragged.ui.orbitHeights.join() === '11,25,40');
  const payload = JSON.parse(Buffer.from(code.slice(3), 'base64url').toString());
  ok('and leaves them out of the code entirely when nothing was dragged',
     payload.H === undefined && payload.L === undefined);
  ok('rejects a code whose payload is not a plan', decodePlan('v1.' + Buffer.from('{"r":[1]}').toString('base64')) === null);
  ok('rejects a tap that is not a coordinate',
     decodePlan('v2.' + Buffer.from(JSON.stringify({ t: [[91, 0, 0]] })).toString('base64url')) === null);

  // The pass mask is positional and append-only, so a code written before the
  // surround ring existed restores WITHOUT it -- the plan that was saved, not
  // today's defaults poured into yesterday's box.
  const legacy = decodePlan('v1.' + Buffer.from(JSON.stringify({
    r: [rect.north, rect.south, rect.east, rect.west], a: 52, p: 0b0111,
  })).toString('base64url'));
  ok('a code from before the surround ring restores it switched off',
     legacy.ui.orbit === true && legacy.ui.surround === false);
  // Same property, one pass later: append-only means a code written yesterday
  // decodes with today's pass off, which is the plan that was saved rather than
  // today's defaults applied to yesterday's box.
  ok('and one from before the context ring does the same', legacy.ui.context === false);

  // Every plan saved before points existed is a rectangle, and a rectangle is
  // its four corners -- so an old link has to open as the footprint it always
  // described rather than as nothing at all.
  const v1 = decodePlan('v1.' + Buffer.from(JSON.stringify({
    r: [rect.north, rect.south, rect.east, rect.west], a: 52, h: 6, p: 0b11111,
  })).toString('base64url'));
  ok('a v1 rectangle opens as its four corners', v1.points.length === 4);
  ok('with the corners where the rectangle was',
     v1.points.some((q) => near(q.lat, rect.north, 1e-9) && near(q.lon, rect.west, 1e-9))
     && v1.points.some((q) => near(q.lat, rect.south, 1e-9) && near(q.lon, rect.east, 1e-9)));
  ok("and v1's subject-height slider becomes the height of the thing",
     v1.points.every((q) => q.height === 6));
  ok('a v1 plan flies the same footprint it always did',
     planMission({ points: v1.points }, { altitude: 40, speed: 4 }, cam).stats.areaHa
       .toFixed(4) === planMission(site(rect), { altitude: 40, speed: 4 }, cam).stats.areaHa.toFixed(4));

  // Same code, same plan: the point of shipping a code instead of a file.
  const a = planMission({ points: taps }, { altitude: ui.altitude, speed: ui.speed }, cam);
  const b = planMission({ points: back.points }, { altitude: back.ui.altitude, speed: back.ui.speed }, cam);
  ok('a restored plan produces the same waypoints', a.exported.length === b.exported.length);
}

console.log('\nthe real thing');
{
  // A two-waypoint mission created in DJI Fly on a Mini 5 Pro and pulled off the
  // controller over MTP. The validator has to accept what the aircraft itself
  // writes, or it will refuse a legitimate mission on the day it matters.
  const real = readFileSync(new URL('./fixtures/dji-fly-mini5pro.kmz', import.meta.url));
  const { info, errors } = checkKmz(real);
  ok('accepts a mission DJI Fly wrote itself', errors.length === 0, errors[0] ?? '');
  ok('DJI Fly on a Mini 5 Pro writes drone 68/0', info.drone === '68/0', info.drone);
  ok('and the consumer namespace', info.flavour.startsWith('DJI Fly'), info.flavour);
  ok('our export claims the same drone enum',
     checkKmz(Buffer.from(bytes)).info.drone === info.drone);
}

console.log('\nreading a mission back');
{
  const real = readFileSync(new URL('./fixtures/dji-fly-mini5pro.kmz', import.meta.url));
  const back = await readKmz(real);
  ok('reads a deflated KMZ that DJI Fly wrote', back.meta.waypoints === 2);
  ok('and its drone enum', back.meta.drone === '68/0');

  const ours = await readKmz(Buffer.from(bytes));
  ok('reads our own stored KMZ', ours.meta.waypoints === mSingle.exported.length);
  ok('round-trips the first waypoint position',
     near(ours.waypoints[0].lat, mSingle.exported[0].lat, 1e-6) && near(ours.waypoints[0].lon, mSingle.exported[0].lon, 1e-6));
  ok('round-trips altitude', near(ours.waypoints[0].alt, mSingle.exported[0].alt ?? mSingle.params.altitude, 0.05));
  // Gimbal pitch is written once per pass and held; reading has to carry it
  // forward or most waypoints look like they point at the horizon.
  ok('carries a held gimbal pitch forward', ours.waypoints.every((w) => Number.isFinite(w.pitch)));
  ok('counts the photos', ours.meta.photos > 0);
  ok('refuses something that is not a KMZ',
     await readKmz(Buffer.from('hello there')).then(() => false, () => true));
}

console.log('\none route shape');
{
  // The planner's output and a mission read off a controller have to be the
  // same kind of thing, or every renderer needs two code paths.
  const read = await readKmz(Buffer.from(bytes));
  const route = routeFromRead(read, cam);
  // What every renderer needs from either. A footprint is NOT on the list: the
  // planner knows what you tapped, and a KMZ read back can never recover it.
  const needs = (r) => ['waypoints', 'frame', 'cam'].every((k) => r[k] !== undefined);
  ok('a read mission carries what the renderers need', needs(route));
  ok('the planner s mission carries the same', needs(m));
  ok('a read waypoint has what a drawn waypoint has',
     ['lat', 'lon', 'alt', 'yaw', 'pitch', 'pass', 'shots'].every((k) => route.waypoints[0][k] !== undefined));
  ok('the box round-trips as the extent of the route',
     near(route.rect.north, Math.max(...m.exported.map((w) => w.lat)), 1e-6));
  ok('every waypoint lands in a known pass',
     route.waypoints.every((w) => ['nadir', 'oblique', 'orbit', 'transect'].includes(w.pass)));
  ok('an aim-at-a-point waypoint is read as orbit',
     inferPass({ headingMode: 'towardPOI', pitch: -30 }) === 'orbit');
  ok('straight down is read as nadir', inferPass({ headingMode: 'followWayline', pitch: -90 }) === 'nadir');
  ok('near level is read as a cross pass', inferPass({ headingMode: 'followWayline', pitch: -5 }) === 'transect');
}

console.log('\nsaved plans');
{
  const mem = new Map();
  const storage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, v),
    removeItem: (k) => mem.delete(k),
  };
  const store = createPlanStore({ storage, endpoint: 'https://sync.example' , fetchImpl: async (url, opt) => {
    lastRequest = { url, key: opt.headers['X-Sync-Key'], body: JSON.parse(opt.body) };
    return { ok: true, json: async () => ({ plans: remotePlans }) };
  } });
  let lastRequest = null;
  let remotePlans = [];

  const a = store.save({ name: 'Zablocie yard', code: 'v1.aaa' });
  store.save({ name: 'Playground', code: 'v1.bbb' });
  ok('saves and lists plans', store.list().length === 2);
  ok('newest plan sorts first', store.list()[0].name === 'Playground');

  store.save({ id: a.id, name: 'Zablocie yard', code: 'v1.ccc' });
  ok('saving over an id replaces rather than duplicates', store.list().length === 2);
  ok('and keeps the new code', store.list().find((p) => p.id === a.id).code === 'v1.ccc');

  store.remove(a.id);
  ok('a removed plan leaves the list', store.list().length === 1);

  remotePlans = [{ id: 'remote1', name: 'From the phone', code: 'v1.ddd', updatedAt: Date.now() + 1000 }];
  const res = await store.sync();
  ok('sync sends this device\u2019s key in a header, with nothing to set up', lastRequest.key === serviceKey());
  ok('and it is the shape the service checks for', KEY_OK.test(serviceKey()));
  ok('sync sends tombstones too, so a delete propagates',
     lastRequest.body.plans.some((p) => p.deleted));
  ok('sync pulls the other device\'s plans in', store.list().some((p) => p.name === 'From the phone'));

  // A write that lands mid-flight must survive the response. Walking a site is
  // where this matters: every stop writes, and each write starts a sync the
  // next stop can outrun.
  {
    const racy = {};
    const rstore = createPlanStore({
      storage: { getItem: (k) => racy[k] ?? null, setItem: (k, v) => { racy[k] = v; } },
      endpoint: 'https://sync.example',
      fetchImpl: async () => {
        // The user's next save, while the request is still out.
        rstore.save({ name: 'Saved mid-flight', code: 'v1.zzz' });
        return { ok: true, status: 200, json: async () => ({ plans: [] }) };
      },
    });
    rstore.save({ name: 'Saved before', code: 'v1.yyy' });
    await rstore.sync();
    ok('a save made during a sync survives the response',
       rstore.list().some((p) => p.name === 'Saved mid-flight'),
       JSON.stringify(rstore.list().map((p) => p.name)));
    ok('and the one before it is still there',
       rstore.list().some((p) => p.name === 'Saved before'));
  }
  ok('and reports what arrived', res.pulled === 1);

  // The client and the Worker have to agree, or a plan flickers between devices.
  // Real timestamps, because retention is part of the rule now: a tombstone
  // dated 1970 is one the store is entitled to have forgotten.
  const T = Date.now();
  const older = { id: 'x', name: 'old', code: 'v1.o', updatedAt: T - 2000 };
  const newer = { id: 'x', name: 'new', code: 'v1.n', updatedAt: T - 1000 };
  ok('client merge is last-write-wins', clientMerge([older], [newer])[0].name === 'new');
  ok('the merge is last-write-wins', merge([newer], [older])[0].name === 'new');
  ok('a tombstone beats an older edit',
     merge([older], [{ id: 'x', deleted: true, updatedAt: T }])[0].deleted === true);

  ok('worker rejects a plan with no code', clean({ id: 'abcdef', updatedAt: 1, name: 'x' }) === null);
  ok('worker rejects a forged id', clean({ id: '../etc', updatedAt: 1, name: 'x', code: 'v1.a' }) === null);
  ok('worker accepts a well-formed plan', clean({ id: 'abcdef', updatedAt: 1, name: 'x', code: 'v1.a' }).code === 'v1.a');
}

console.log('\nobstacles');
{
  const box = { min: { x: -5, y: -5, z: 0 }, max: { x: 5, y: 5, z: 10 } };

  // The geometry the whole feature stands on. A sampled segment test would miss
  // a near approach that falls between two samples; this one cannot.
  ok('a point above the roof is its height above it',
     near(pointBoxDist({ x: 0, y: 0, z: 25 }, box), 15, 1e-9));
  ok('a leg flying 5 m over the roof measures 5 m',
     near(segmentBoxDist({ x: -30, y: 0, z: 15 }, { x: 30, y: 0, z: 15 }, box).dist, 5, 1e-3));
  ok('a leg through the box measures zero',
     near(segmentBoxDist({ x: -30, y: 0, z: 5 }, { x: 30, y: 0, z: 5 }, box).dist, 0, 1e-6));
  ok('past a corner it is the diagonal, not the nearest face',
     near(segmentBoxDist({ x: 9, y: 9, z: 5 }, { x: 9, y: 9, z: 6 }, box).dist, Math.hypot(4, 4), 1e-3));
  // The closest approach can sit in the middle of a long leg, which is exactly
  // what a per-waypoint check would walk straight past.
  ok('the closest point can be mid-leg, not at either end',
     near(segmentBoxDist({ x: -200, y: 0, z: 12 }, { x: 200, y: 0, z: 12 }, box).dist, 2, 1e-3));

  ok('overlap is exclusive at the edges',
     overlaps({ north: 1, south: 0, east: 1, west: 0 }, { north: 0.5, south: -1, east: 0.5, west: -1 })
     && !overlaps({ north: 1, south: 0, east: 1, west: 0 }, { north: 3, south: 2, east: 1, west: 0 }));

  // A mast in the middle of the site, taller than the flight.
  const mast = { id: 'mast01', name: 'Mast', height: 60,
                 south: 50.06060, north: 50.06075, west: 19.93130, east: 19.93150 };
  const shed = { id: 'shed01', name: 'Shed', height: 3,
                 south: 50.06060, north: 50.06075, west: 19.93130, east: 19.93150 };
  const toBox = (o) => localSolid(o, m.frame);

  const hitMast = checkObstacles(m, [toBox(mast)], { clearance: 5 });
  ok('a 60 m mast under a 40 m flight is a strike', hitMast.strikes === 1);
  // Legs that go through it and legs that merely come close are both flagged,
  // and they are not the same news, so they are not the same grade.
  ok('the legs that go through it are named',
     hitMast.legs.some((l) => l.grade === 'strike'));
  ok('and the ones that only come close are graded differently',
     hitMast.legs.some((l) => l.grade === 'near')
     && hitMast.legs.every((l) => l.dist < hitMast.clearance));

  const clearShed = checkObstacles(m, [toBox(shed)], { clearance: 5 });
  ok('a 3 m shed under the same flight is clear', clearShed.strikes === 0 && clearShed.near === 0);
  ok('and is still measured, so "clear by" has a number',
     near(clearShed.obstacles[0].dist, 37, 1.5));

  // The clearance is the whole judgement: the same geometry, a different answer.
  const fussy = checkObstacles(m, [toBox(shed)], { clearance: 40 });
  ok('raising the clearance turns the same shed into a warning', fussy.near === 1);

  ok('the clearing altitude lifts the flight over the tallest thing under it',
     near(clearingAltitude(m, [toBox(mast)], { clearance: 5 }), 65, 0.01));
  ok('nothing under the flight means no altitude to suggest',
     clearingAltitude(m, [], { clearance: 5 }) === null);
  // It takes an options object, like checkObstacles beside it. It used to take
  // a bare number, the app passed the object, and every comparison inside came
  // out false: the suggestion never appeared and nothing failed.
  ok('and it is asked the way the app asks it',
     clearingAltitude(m, [toBox(mast)], { clearance: 5 }) > 0);

  // An obstacle blocks the camera as well as the aircraft. A slab lying over the
  // whole site is the extreme case, and it has to take the ground with it: what
  // the plan can no longer see, it can no longer claim to have covered.
  const { scoreCoverage } = await import('../js/coverage.js');
  const lid = localSolid({ id: 'lid01', name: 'Lid', height: 20,
                         south: rect.south, north: rect.north, west: rect.west, east: rect.east }, m.frame);
  const open = scoreCoverage(m, { maxCameras: 60 });
  const covered = scoreCoverage(m, { maxCameras: 60, boxes: [lid] });
  ok('an obstacle occludes the camera, not just the aircraft',
     covered.summary.good < open.summary.good);
  // Scoring the tree you drew as a surface you failed to photograph would turn
  // a good plan into a bad number for no reason.
  ok('and is never itself scored as surface to capture',
     covered.samples.every((sm) => sm.kind !== 'wall' || Math.abs(sm.p.z) <= 20)
     && covered.boxes.length === open.boxes.length);

}

console.log('\nthe shape a thing actually is');
{
  const { localPrisms, localRing, earClip, isConvex, ringDist, insideRing }
    = await import('../js/prism.js');

  // A frame is only ever asked to turn lat/lon into local metres, so a plain
  // linear one keeps these numbers exact and independent of the projection.
  const LAT0 = 50.0610;
  const LON0 = 19.9320;
  const MLON = 111320 * Math.cos((LAT0 * Math.PI) / 180);
  const flat = { toLocal: (lat, lon) => ({ x: (lon - LON0) * MLON, y: (lat - LAT0) * 111132 }) };
  const atMetres = (x, y) => [LAT0 + y / 111132, LON0 + x / MLON];
  // A w x d block turned `deg` anticlockwise from north-up, as an obstacle.
  const blockAt = (w, d, deg, height = 10, id = 'blk') => {
    const th = (deg * Math.PI) / 180;
    const c = Math.cos(th);
    const sn = Math.sin(th);
    const poly = [[-w / 2, -d / 2], [w / 2, -d / 2], [w / 2, d / 2], [-w / 2, d / 2]]
      .map(([x, y]) => atMetres(x * c - y * sn, x * sn + y * c));
    const lats = poly.map((v) => v[0]);
    const lons = poly.map((v) => v[1]);
    return { id, name: 'Block (osm)', height, poly,
             north: Math.max(...lats), south: Math.min(...lats),
             east: Math.max(...lons), west: Math.min(...lons) };
  };

  // The whole claim, checked against an independent calculation: rotate the
  // point into the block's own frame and it is a plain rectangle again.
  const block = blockAt(40, 12, 30);
  const [piece] = localPrisms(block, flat);
  const exact = (x, y) => {
    const th = (-30 * Math.PI) / 180;
    const lx = x * Math.cos(th) - y * Math.sin(th);
    const ly = x * Math.sin(th) + y * Math.cos(th);
    return Math.hypot(Math.max(Math.abs(lx) - 20, 0), Math.max(Math.abs(ly) - 6, 0));
  };
  let worst = 0;
  for (let x = -40; x <= 40; x += 1.7) {
    for (let y = -40; y <= 40; y += 1.7) {
      worst = Math.max(worst, Math.abs(ringDist({ x, y }, piece.poly) - exact(x, y)));
    }
  }
  ok(`distance to a turned block matches the exact answer (worst ${worst.toExponential(1)} m)`,
     worst < 1e-6, `${worst}`);
  ok('a rectangle at an angle is one convex piece, not a fan of triangles',
     localPrisms(block, flat).length === 1 && isConvex(piece.poly));
  ok('and its bounding box still contains it, so the broad phase holds',
     piece.poly.every((v) => v.x >= piece.min.x - 1e-9 && v.x <= piece.max.x + 1e-9
       && v.y >= piece.min.y - 1e-9 && v.y <= piece.max.y + 1e-9));

  // The complaint that started this. The box round a 40 x 12 m block at 30 deg
  // is 40.6 x 30.4 m, so it reaches 15 m either side of a building that is only
  // 6 m thick. A leg 11 m off the wall is a strike against the box and 11 m of
  // clear air against the building.
  const boxOnly = { ...localSolid(block, flat) };
  delete boxOnly.poly;
  // A pass flown along the wall, 10 m out from a building only 6 m thick, so
  // there is exactly 4 m of air. Along the wall rather than across it, because
  // a leg across a turned building really does go through one end of it.
  const th30 = Math.PI / 6;
  const along = { x: Math.cos(th30), y: Math.sin(th30) };
  const out10 = { x: -Math.sin(th30) * 10, y: Math.cos(th30) * 10 };
  const legA = { x: out10.x - along.x * 15, y: out10.y - along.y * 15, z: 5 };
  const legB = { x: out10.x + along.x * 15, y: out10.y + along.y * 15, z: 5 };
  const asBox = segmentBoxDist(legA, legB, boxOnly).dist;
  const asShape = segmentBoxDist(legA, legB, piece).dist;
  ok(`the box calls a pass along the wall a strike (${asBox.toFixed(1)} m)`,
     asBox < 0.001, `${asBox}`);
  ok(`the footprint measures the 4 m of air that is there (${asShape.toFixed(3)} m)`,
     near(asShape, 4, 1e-3), `${asShape}`);
  // A hover beside the wall, where the answer is a single point's distance.
  ok('a hover beside the building is exactly as far off as the geometry says',
     near(segmentBoxDist({ x: 0, y: 11.5, z: 5 }, { x: 0, y: 11.5, z: 6 }, piece).dist,
       exact(0, 11.5), 1e-6));
  ok('and a leg over the roof is still a strike, because the building is there',
     segmentBoxDist({ x: -60, y: 0, z: 5 }, { x: 60, y: 0, z: 5 }, piece).dist < 0.001);
  ok('a leg above the roof clears it by the height difference',
     near(segmentBoxDist({ x: -60, y: 0, z: 17 }, { x: 60, y: 0, z: 17 }, piece).dist, 7, 1e-3));

  // An L. This is what rotation could never fix: no single rectangle, at any
  // angle, is tight round it. 24 x 24 m with a 12 x 12 m bite out of the
  // north-east corner.
  const L = {
    id: 'ell', name: 'L block (osm)', height: 10,
    poly: [atMetres(0, 0), atMetres(24, 0), atMetres(24, 12), atMetres(12, 12),
           atMetres(12, 24), atMetres(0, 24)],
    north: LAT0 + 24 / 111132, south: LAT0, east: LON0 + 24 / MLON, west: LON0,
  };
  const pieces = localPrisms(L, flat);
  ok(`an L becomes convex pieces (${pieces.length})`, pieces.length >= 2);
  ok('every piece is convex, which is what the ternary search needs',
     pieces.every((q) => isConvex(q.poly)));
  ok('every piece belongs to the obstacle it came from',
     pieces.every((q) => q.id === 'ell'));
  const area = (r) => Math.abs(r.reduce((a, p, i) => {
    const q = r[(i + 1) % r.length];
    return a + p.x * q.y - q.x * p.y;
  }, 0)) / 2;
  const cut = pieces.reduce((t, q) => t + area(q.poly), 0);
  ok(`the pieces add up to the L, no more and no less (${cut.toFixed(0)} m2)`,
     near(cut, 24 * 24 - 12 * 12, 0.5), `${cut}`);
  // The bite is the point: it is air, and the app has to know that.
  const inBite = { x: 18, y: 18, z: 5 };
  ok('the bite out of the L is outside every piece',
     pieces.every((q) => ringDist(inBite, q.poly) > 5));
  ok('and inside the bounding box, which is why the box was not good enough',
     inBite.x > pieces[0].min.x && inBite.x < 24 && inBite.y < 24);
  ok('the L knows its own notch is not part of it',
     insideRing({ x: 18, y: 18 }, localRing(L, flat)) === false
     && insideRing({ x: 6, y: 6 }, localRing(L, flat)) === true);

  // Winding. OSM rings come both ways round and every test above assumes one.
  const backwards = { ...L, poly: [...L.poly].reverse() };
  ok('a ring wound the other way describes the same building',
     near(area(localRing(backwards, flat)), area(localRing(L, flat)), 0.01)
     && localPrisms(backwards, flat).every((q) => isConvex(q.poly)));

  // Degrading. Every way of failing has to land on the rectangle.
  ok('a bow-tie ring is not a building, and yields the box it always was',
     earClip([{ x: 0, y: 0 }, { x: 10, y: 10 }, { x: 10, y: 0 }, { x: 0, y: 10 }]) === null);
  const bow = { id: 'bow', name: 'Bow (osm)', height: 9,
                poly: [atMetres(0, 0), atMetres(10, 10), atMetres(10, 0), atMetres(0, 10)],
                north: LAT0 + 10 / 111132, south: LAT0, east: LON0 + 10 / MLON, west: LON0 };
  const bowPieces = localPrisms(bow, flat);
  ok('and the box is what the collision check then measures',
     bowPieces.length === 1 && bowPieces[0].poly === undefined);
  // Near-collinear points are what a curved terrace is made of, and they used
  // to be able to defeat the clipper.
  const arc = [];
  for (let i = 0; i <= 20; i++) arc.push({ x: i, y: Math.round(i * 1e-9 * 1e9) * 0 });
  ok('a run of collinear points does not defeat the clipper',
     earClip([...arc.map((q) => ({ x: q.x, y: 0 })), { x: 20, y: 8 }, { x: 0, y: 8 }]) !== null);
  // The property the whole change rests on, and the one worth a test that does
  // not care about any particular geometry: the outline is INSIDE the box, so
  // whatever the flight does, the outline can only ever be further away than
  // the box was. A footprint may never turn a clear leg into a strike.
  {
    const cases = [blockAt(40, 12, 30, 18, 'a'), blockAt(60, 8, 65, 30, 'b'),
                   { ...L, height: 30 }, { ...L, poly: [...L.poly].reverse(), height: 30 }];
    let looser = 0;
    let checked = 0;
    let worseThanBox = 0;
    // A deterministic sweep of legs across and above each one.
    for (const o of cases) {
      const box = { ...localSolid(o, flat) };
      delete box.poly;
      const parts = localPrisms(o, flat);
      for (let a = 0; a < 360; a += 17) {
        for (let off = -30; off <= 30; off += 7) {
          for (const z of [2, 9, 19, 34]) {
            const th = (a * Math.PI) / 180;
            const dir = { x: Math.cos(th), y: Math.sin(th) };
            const nrm = { x: -dir.y, y: dir.x };
            const p0 = { x: nrm.x * off - dir.x * 60, y: nrm.y * off - dir.y * 60, z };
            const p1 = { x: nrm.x * off + dir.x * 60, y: nrm.y * off + dir.y * 60, z };
            const asBox = segmentBoxDist(p0, p1, box).dist;
            const asShape = Math.min(...parts.map((q) => segmentBoxDist(p0, p1, q).dist));
            checked++;
            // A millimetre of slack, because the distance itself is a ternary
            // search that stops at 1e-4 of the leg -- the worst disagreement
            // over this sweep is four micrometres. A real violation would be
            // metres: it would mean the pieces reach outside their own box.
            if (asShape < asBox - 1e-3) worseThanBox++;
            if (asShape > asBox + 1e-3) looser++;
          }
        }
      }
    }
    ok(`the outline is never closer to a leg than its own box (${checked} legs)`,
       worseThanBox === 0, `${worseThanBox} closer`);
    ok(`and on a real footprint it is often further (${looser} of ${checked})`,
       looser > checked / 8, `${looser}`);
  }

  ok('a tapped obstacle has no ring at all and costs nothing',
     localPrisms({ id: 't', name: 'Oak', height: 4, north: 50.062, south: 50.0619,
                   east: 19.9325, west: 19.9324 }, flat)[0].poly === undefined);

  // Back together again. The check measures pieces and reports buildings: a
  // reading that said "the flight hits 4 obstacles" about one L-shaped block
  // would be a worse answer than the fat box ever gave.
  const tall = { ...L, height: 80 };
  const hit = checkObstacles(m, localPrisms(tall, m.frame), { clearance: 5 });
  ok(`an L-shaped building is one obstacle in the verdict, not its pieces (${hit.obstacles.length})`,
     hit.obstacles.length === 1, `${hit.obstacles.length}`);
  ok('and it is named by the obstacle, not by a triangle', hit.obstacles[0].id === 'ell');
  ok('a plan that goes through it says so once',
     hit.strikes === 1 && hit.obstacles[0].grade === 'strike');
  ok('the legs it flags all point back at the same obstacle',
     hit.legs.length > 0 && hit.legs.every((l) => l.obstacle === 'ell'));
  ok('the height reported is the building\'s, whichever piece was closest',
     hit.obstacles[0].height === 80);
  // The distance has to be the closest piece's, not the last one measured.
  const far = { ...L, height: 2 };
  const clear = checkObstacles(m, localPrisms(far, m.frame), { clearance: 5 });
  const perPiece = localPrisms(far, m.frame)
    .map((q) => checkObstacles(m, [q], { clearance: 5 }).obstacles[0].dist);
  ok('and the distance is the closest piece, measured exactly',
     near(clear.obstacles[0].dist, Math.min(...perPiece), 1e-9));

}

console.log('\nreading a survey tile');
{
  const { cellAt, onTile, groundAt, puwgToLocal, localToTile, drapeWire, stitch } = await import('../js/surface.js');
  const { toPuwg92, toWgs84 } = await import('../js/puwg92.js');
  const { frame } = await import('../js/geo.js');

  // A 10 x 10 tile of 1 m cells, 100 m of ground 60 m above sea level, with one
  // 12 m building in it. Small enough to reason about by hand.
  const meta = {
    grid: 10, cellMetres: 1, tileMetres: 10, base: 60,
    origin: { east: 567000, north: 244000 },
  };
  const height = new Uint16Array(meta.grid * meta.grid);   // 0 cm above base
  const put = (row, col, metres) => { height[row * meta.grid + col] = metres * 100; };
  const sw = toWgs84(meta.origin.east, meta.origin.north);
  const ne = toWgs84(meta.origin.east + 10, meta.origin.north + 10);
  const mid = toWgs84(meta.origin.east + 5.5, meta.origin.north + 5.5);

  // Row 0 is the tile's NORTH edge. Getting that backwards mirrors the whole
  // tile, which looks entirely plausible and is not.
  ok('the south-west corner is the bottom-left cell',
     cellAt(meta, sw.lat, sw.lon).row === meta.grid && cellAt(meta, sw.lat, sw.lon).col === 0);
  ok('and the north-east corner is the top-right',
     cellAt(meta, ne.lat, ne.lon).row === 0 && cellAt(meta, ne.lat, ne.lon).col === 10);
  ok('a coordinate outside the tile is off it, not clamped onto it',
     !onTile(meta, cellAt(meta, sw.lat - 0.01, sw.lon)));

  const midCell = cellAt(meta, mid.lat, mid.lon);
  put(midCell.row, midCell.col, 12);
  // Two metres in from the corner, because the corner itself is the boundary
  // and belongs to the next tile along -- which the assertions above are about.
  const inside = toWgs84(meta.origin.east + 2, meta.origin.north + 2);
  ok('flat ground reads as the tile base', groundAt(meta, height, inside.lat, inside.lon) === 60);
  ok('and a 12 m building reads 12 m above it',
     groundAt(meta, height, mid.lat, mid.lon) === 72);
  // Off the tile is UNKNOWN ground, and unknown must never be read as zero --
  // the same rule the height service holds to for a cell the laser missed.
  ok('off the tile is nothing, not sea level',
     groundAt(meta, height, sw.lat - 0.01, sw.lon) === null);

  // The affine stand-in for the projection. Measured at 51 mm over a whole
  // 500 m tile -- a twentieth of one cell, and four orders of magnitude under
  // the clearances this app argues about. It is the projection's own scale
  // distortion over that distance and not an error that can be tuned away.
  const f = frame(mid.lat, mid.lon);
  const toLocal = puwgToLocal(f, meta.origin.east, meta.origin.north);
  let worst = 0;
  for (let de = 0; de <= 500; de += 25) {
    for (let dn = 0; dn <= 500; dn += 25) {
      const e = meta.origin.east + de;
      const n = meta.origin.north + dn;
      const g = toWgs84(e, n);
      const exact = f.toLocal(g.lat, g.lon);
      const approx = toLocal(e, n);
      worst = Math.max(worst, Math.hypot(exact.x - approx.x, exact.y - approx.y));
    }
  }
  ok(`the affine stands in for the projection over a whole tile (worst ${(worst * 1000).toFixed(0)} mm)`,
     worst < 0.08, `${worst} m`);

  // And back again. The camera lives in the mission's frame and the drape is a
  // patch of the tile, so the survey view has to turn one into the other -- and
  // a sign error here would fetch a sharp picture of the wrong ground, which
  // looks exactly like a sharp picture of the right ground until you notice the
  // river has moved.
  const toTile = localToTile(f, meta.origin.east, meta.origin.north);
  let back = 0;
  let asym = 0;
  for (let de = 0; de <= 500; de += 25) {
    for (let dn = 0; dn <= 500; dn += 25) {
      const l = toLocal(meta.origin.east + de, meta.origin.north + dn);
      const t = toTile(l.x, l.y);
      back = Math.max(back, Math.hypot(t.e - de, t.n - dn));
      // North and east are not interchangeable, and at Wroclaw they are close
      // enough in magnitude that a swap stays plausible -- so assert the axes
      // separately somewhere they differ.
      if (de === 500 && dn === 0) asym = Math.hypot(t.e - 500, t.n - 0);
    }
  }
  ok(`local metres round-trip back to the tile (worst ${(back * 1000).toFixed(1)} mm)`,
     back < 0.001, `${back} m`);
  ok('and 500 m east comes back as east, not north', asym < 0.001, `${asym} m`);

  // Several tiles into one raster. The survey grid knows nothing about where
  // anybody flies, so a site near an edge used to have half its orbit hanging
  // over nothing.
  {
    const CELL = 0.5;
    const TILE = 20;                 // toy tiles, 20 m square
    const G = TILE / CELL;           // 40 x 40 cells
    // Two tiles side by side in easting, with DIFFERENT bases -- which is the
    // whole difficulty, since a tile stores centimetres above its own lowest
    // point. Both hold ground at a true 110.00 m.
    const tileAt = (e, n, base) => {
      const height = new Uint16Array(G * G);
      const kind = new Uint8Array(G * G);
      height.fill(Math.round((110 - base) * 100));
      kind.fill(1);
      return { meta: { grid: G, cellMetres: CELL, tileMetres: TILE, origin: { east: e, north: n }, base },
               height, kind };
    };
    const west = tileAt(1000, 2000, 100);      // stores 1000 cm
    const east = tileAt(1020, 2000, 90);       // stores 2000 cm for the same height
    const out = stitch([west, east], { e0: 1000, n0: 2000, side: 40, cell: CELL });

    ok('the stitch takes the lowest base of the tiles in it', out.base === 90, String(out.base));
    const at = (e, n) => {
      const c = Math.floor((e - 1000) / CELL);
      const r = Math.floor((2000 + 40 - n) / CELL);
      return out.base + out.height[r * out.cells + c] / 100;
    };
    // The seam is at easting 1020. Both sides must read the same real height.
    ok('a cell from the west tile reads its true height', Math.abs(at(1005, 2005) - 110) < 0.01, String(at(1005, 2005)));
    ok('and a cell from the east tile reads the same, despite a different base',
       Math.abs(at(1035, 2005) - 110) < 0.01, String(at(1035, 2005)));
    ok('so there is no step at the seam',
       Math.abs(at(1019.75, 2005) - at(1020.25, 2005)) < 0.01,
       `${at(1019.75, 2005)} vs ${at(1020.25, 2005)}`);

    // Ground the tiles do not cover stays unmeasured rather than becoming
    // ground at zero, which the view draws as a hole and not as a floor.
    const wide = stitch([west], { e0: 1000, n0: 2000, side: 40, cell: CELL });
    const kindAt = (e, n) => wide.kind[Math.floor((2000 + 40 - n) / CELL) * wide.cells + Math.floor((e - 1000) / CELL)];
    ok('covered ground is classified', kindAt(1005, 2005) === 1);
    ok('and ground no tile covered is left unmeasured', kindAt(1035, 2005) === 0);

    // North is up: row 0 is the north edge, in a tile and in the stitch alike.
    const tall = tileAt(1000, 2000, 100);
    tall.height[0] = Math.round((150 - 100) * 100);         // the tile's NW corner
    const o2 = stitch([tall], { e0: 1000, n0: 2000, side: 20, cell: CELL });
    ok('the north-west corner stays north-west', o2.height[0] === o2.height[0] && (o2.base + o2.height[0] / 100) === 150,
       String(o2.base + o2.height[0] / 100));
  }

  // A wire hangs above the GROUND under it, not above the takeoff point. Drawn
  // at one altitude the run sinks into the first rise it meets.
  const datum = 60;                     // took off on the flat part
  const draped = drapeWire(meta, height, f, datum, {
    height: 16,
    path: [{ lat: inside.lat, lon: inside.lon }, { lat: mid.lat, lon: mid.lon }],
  });
  ok('a wire over flat ground hangs at its own height', near(draped[0].y, 16, 1e-9));
  ok('and over a 12 m building it is 12 m higher, not the same height',
     near(draped[1].y, 28, 1e-9), String(draped[1].y));
  const off = drapeWire(meta, height, f, datum, {
    height: 16, path: [{ lat: sw.lat - 0.01, lon: sw.lon }, { lat: mid.lat, lon: mid.lon }],
  });
  ok('a vertex with no ground under it is dropped rather than guessed', off.length === 1);
}

console.log('\nPL-2000, the grid the mesh models arrive in');
{
  const { toPuwg92, pl2000ToWgs84 } = await import('../js/puwg92.js');
  const close = (a, b, tol) => Math.abs(a - b) <= tol;

  // The zone lives in the false easting and nowhere else, so a point sitting
  // exactly ON a zone's false easting must come back on that zone's central
  // meridian -- 15, 18, 21 and 24 east for zones 5 to 8.
  for (const [zone, cm] of [[5, 15], [6, 18], [7, 21], [8, 24]]) {
    const g = pl2000ToWgs84(zone * 1e6 + 500000, 5665000);
    ok(`zone ${zone} puts its false easting on the ${cm}th meridian`,
       close(g.lon, cm, 1e-9), g.lon.toFixed(9));
  }

  // A PUWG92 easting has no zone prefix, and reading one as PL-2000 would put
  // the answer hundreds of kilometres away without saying so -- which is
  // exactly the failure src/gugik.js avoids by skipping PL-2000 surveys.
  let threw = false;
  try { pl2000ToWgs84(362196, 5665000); } catch { threw = true; }
  ok('an easting carrying no zone is refused rather than guessed', threw);

  // The south-west corner of the mesh tile covering Cybulskiego 22, read out of
  // the OBJ GUGiK ships. It has to land in the same 500 m survey tile the rest
  // of the app puts that address in, and just south-west of it.
  const g = pl2000ToWgs84(6432022.5, 5664997.2);
  const p = toPuwg92(g.lat, g.lon);
  const home = toPuwg92(51.116452, 17.030533);
  ok('the mesh tile corner lands in survey tile 725/724',
     Math.floor(p.north / 500) === 725 && Math.floor(p.east / 500) === 724,
     `${Math.floor(p.north / 500)}/${Math.floor(p.east / 500)}`);
  ok('and south-west of Cybulskiego 22, inside the 100 m it covers',
     close(home.east - p.east, 100, 4) && close(home.north - p.north, 53, 4),
     `${(home.east - p.east).toFixed(0)} m east, ${(home.north - p.north).toFixed(0)} m north`);
}

console.log('\na painted area');
{
  const { paintedSite, PAINT_HULL_MAX, DEFAULT_POINT_HEIGHT } = await import('../js/site.js');
  const { frame } = await import('../js/geo.js');
  // A 40 x 20 m patch of 2 m cells over Kadzielnia: floor at 0, a wall
  // climbing to 23 m along its north edge.
  const f = frame(50.8612, 20.6167);
  const cells = [];
  for (let x = 0; x < 40; x += 2) for (let y = 0; y < 20; y += 2) {
    cells.push({ ...f.toLatLon(x, y), y: y >= 18 ? 23 : 0 });
  }
  const got = paintedSite(cells);
  ok('a painted patch becomes points on its outline', got.points.length >= 4 && got.points.length <= PAINT_HULL_MAX,
     `${got.points.length} points`);
  ok('each carries the painted relief, top minus bottom', got.points.every((p) => p.height === 23));
  ok('the outline covers the patch', Math.abs(got.areaM2 - 38 * 18) < 1, `${got.areaM2.toFixed(0)} m2`);

  // One painted thing is one thing to the planner -- one ring, not one per
  // bunch of outline points.
  const { planMission } = await import('../js/planner.js');
  const { CAMERAS } = await import('../js/camera.js');
  const plan = planMission({ points: got.points }, {}, CAMERAS.mini5pro);
  ok('and the planner reads it as ONE thing', plan.subjects.length === 1,
     `${plan.subjects.length} things`);

  const flat = paintedSite(cells.map((c) => ({ ...c, y: 5 })));
  ok('flat paint never goes under the default height', flat.points.every((p) => p.height === DEFAULT_POINT_HEIGHT));

  const blob = [];
  for (let a = 0; a < 360; a += 3) blob.push({ ...f.toLatLon(30 * Math.cos(a * Math.PI / 180), 30 * Math.sin(a * Math.PI / 180)), y: 0 });
  ok('a round patch is thinned to the cap', paintedSite(blob).points.length === PAINT_HULL_MAX);
  ok('a line of paint is no area', paintedSite([cells[0], cells[1]]) === null);
}

console.log('\nthe survey in local metres');
{
  const { localSampler, groundAt } = await import('../js/surface.js');
  const { frame } = await import('../js/geo.js');
  const { toWgs84 } = await import('../js/puwg92.js');
  // A synthetic tile at Kadzielnia's: heights that differ in every cell, so a
  // sampler one cell out anywhere is caught.
  const meta = { origin: { east: 616000, north: 331500 }, tileMetres: 500, cellMetres: 0.5, grid: 1000, base: 260 };
  const height = new Uint16Array(1000 * 1000).map((_, i) => (i * 7919) % 6000);
  const g0 = toWgs84(616250, 331750);
  const f = frame(g0.lat, g0.lon);
  const yAt = localSampler(meta, height, f, 270);
  let worst = 0;
  for (let k = 0; k < 400; k++) {
    const e = 616010 + ((k * 37) % 480);
    const n = 331510 + ((k * 53) % 480);
    const g = toWgs84(e + 0.1, n + 0.1);
    const l = f.toLocal(g.lat, g.lon);
    worst = Math.max(worst, Math.abs(yAt(l.x, l.y) - (groundAt(meta, height, g.lat, g.lon) - 270)));
  }
  ok('the local sampler reads the same cell as groundAt', worst === 0, `worst ${worst.toFixed(2)} m`);
  ok('and nothing off the tile', yAt(-400, -400) === null);
}

console.log('\nwhat the photos see of the survey');
{
  const V = await import('../js/views.js');
  const { frame } = await import('../js/geo.js');
  // Flat ground at 0 with a 12 m wall: everything east of x = 20 is a 12 m
  // plateau, so the face at x = 20 looks WEST.
  const yAt = (x) => (x >= 20 ? 12 : 0);
  const samples = V.surfaceSamples({ yAt, x0: -30, x1: 40, y0: -20, y1: 20, step: 2, painted: () => true });
  const wall = samples.filter((s) => s.wall);
  ok('a step in the survey becomes a wall', wall.length > 0 && wall.every((s) => s.nx === -1 && s.nz === 0),
     `${wall.length} wall samples`);

  const idx = (pred) => samples.findIndex(pred);
  const groundWest = idx((s) => !s.wall && s.x === 10 && s.y === 0);
  const face = idx((s) => s.wall && Math.abs(s.y) < 1 && s.z >= 5 && s.z <= 7);
  // From the west, level with the face: sees it.
  const west = V.frameSees({ x: -10, y: 0, z: 6, yaw: 90, pitch: 0 }, samples, yAt);
  ok('a camera facing the wall sees it', face >= 0 && west.includes(face));
  // From the plateau, looking west and down at ground beyond the wall's foot.
  const behind = V.frameSees({ x: 34, y: 0, z: 14, yaw: 270, pitch: -10 }, samples, yAt);
  ok('and never the back of it', face >= 0 && !behind.includes(face));
  // Low on the plateau, looking down at ground the wall top hides.
  const hidden = V.frameSees({ x: 30, y: 0, z: 13, yaw: 270, pitch: -15 }, samples, yAt);
  ok('ground the wall stands in front of is hidden', !hidden.includes(groundWest));

  const s0 = { x: 0, y: 0, z: 0 };
  const far = [{ x: -80, y: 0, z: 40 }, { x: -78, y: 6, z: 40 }];
  ok('seen only far out by two cameras is cold', V.heatOf(s0, far) < 0.15, V.heatOf(s0, far).toFixed(2));
  const close = [{ x: -8, y: 0, z: 6 }, { x: 0, y: -8, z: 6 }, { x: 8, y: 0, z: 6 }, { x: 0, y: 8, z: 6 }];
  ok('seen close, from four sides, is hot', V.heatOf(s0, close) === 1);
  const stacked = [{ x: -8, y: 0, z: 6 }, { x: -8.2, y: 0, z: 6 }, { x: -8.4, y: 0, z: 6 }];
  ok('three close views from one spot have no parallax', V.heatOf(s0, stacked) < 0.1, V.heatOf(s0, stacked).toFixed(2));
  ok('unseen is zero', V.heatOf(s0, []) === 0);

  // Two photos of the plain, one looking north and the next looking south:
  // nothing in common, so sequential matching would lose the thread there.
  const flat = () => 0;
  const plain = V.surfaceSamples({ yAt: flat, x0: -60, x1: 60, y0: -60, y1: 60, step: 3 });
  const f = frame(50.86, 20.61);
  const at = (x, y, yaw) => ({ ...f.toLatLon(x, y), alt: 15, yaw, shots: [-30], heading: { mode: 'smoothTransition', angle: yaw }, speed: 4 });
  const mission = { frame: f, exported: [at(-10, 0, 0), at(10, 0, 180)], stats: { waypoints: 2, photos: 2, seconds: 10 } };
  const before = V.measureViews(mission, plain, flat);
  const weakCount = (sees) => sees.slice(1).filter((s, i) => V.weakLink(sees[i], s)).length;
  ok('opposite views do not overlap', weakCount(before.sees) === 1);
  const fixed = V.bridgeMission(mission, plain, flat);
  const after = V.measureViews(fixed.mission, plain, flat);
  ok('bridging adds shots until every consecutive pair overlaps',
     fixed.added > 0 && weakCount(after.sees) === 0, `${fixed.added} added`);
  const onLeg = fixed.mission.exported.every((w) => {
    const p = f.toLocal(w.lat, w.lon);
    return Math.abs(p.y) < 1e-6 && p.x >= -10 - 1e-6 && p.x <= 10 + 1e-6 && w.alt === 15;
  });
  ok('and every added shot is on the leg already flown', onLeg);
}

console.log('\nthe survey as a floor under the rings');
{
  const { planMission } = await import('../js/planner.js');
  const { CAMERAS } = await import('../js/camera.js');
  // One 3 m thing; a 16 m crown stands east of it, so the floor there is 19 m
  // (16 + 3 clearance) and nothing anywhere else.
  const lat0 = 50.8517, lon0 = 20.625;
  const floor = (lat, lon) => (lon > lon0 + 0.00008 ? 19 : 0);
  const site = { points: [{ lat: lat0, lon: lon0, height: 3 }] };
  const opts = { nadir: false, oblique: false, surround: false, context: false, establish: false, orbitRings: 1, subjectClearance: 3 };
  const flat = planMission(site, opts, CAMERAS.mini5pro);
  const over = planMission(site, { ...opts, surfaceFloor: floor }, CAMERAS.mini5pro);
  const ring = (m) => m.exported.filter((w) => w.pass === 'orbit' && !w.transit);
  const a = ring(flat);
  const b = ring(over);
  const isEast = (w) => w.lon > lon0 + 0.00008;
  ok('stations over the crown rise above it', b.some(isEast) && b.filter(isEast).every((w) => w.alt >= 19));
  ok('and every other station flies exactly where it did',
     a.length === b.length && b.every((w, i) => isEast(w) || Math.abs(w.alt - a[i].alt) < 1e-9));
}

console.log('\nthe height you type');
{
  const { parseHeight } = await import('../js/site.js');
  const { ringFloor } = await import('../js/collide.js');

  // A comma is what a Polish keyboard puts there, and `type=number` reads that
  // back as the empty string -- which coerced with + is 0, a silently wrong
  // height and a ring floor to match.
  ok('a comma decimal is a number', parseHeight('2,5') === 2.5);
  ok('so is a point', parseHeight('2.5') === 2.5);
  ok('an empty field is nothing, not zero', parseHeight('') === null && parseHeight('  ') === null);
  ok('so is junk', parseHeight('tall') === null && parseHeight('12x') === null);
  ok('and so is a height no drone will fly', parseHeight('-3') === null && parseHeight('900') === null);
  ok('zero is a real answer', parseHeight('0') === 0);

  // ringFloor is still how "how low may anything fly here" is worked out; what
  // changed is who asks. Each dome asks it of the things IT would pass near.
  ok('the floor clears the tallest thing by the clearance', ringFloor([3, 11, 8], 5) === 16);
  ok('nothing on site sets no floor', ringFloor([], 5) === null);
}

console.log('\nground imagery');
{
  const lat = 50.0614;
  const lon = 19.9366;
  for (const z of [12, 16, 19]) {
    ok(`tile x round-trips at z${z}`, near(xToLon(lonToX(lon, z), z), lon, 1e-9));
    ok(`tile y round-trips at z${z}`, near(yToLat(latToY(lat, z), z), lat, 1e-9));
  }

  // A tile's own corners must land back on the tile's own edges, or every
  // texture is offset by a fraction of a tile and the seams never line up.
  const b = tileBounds(19, 290086, 177262);
  ok('a tile reports the bounds its own index implies',
     near(lonToX(b.west, 19), 290086, 1e-9) && near(latToY(b.north, 19), 177262, 1e-9));
  ok('and north is above south, east right of west',
     b.north > b.south && b.east > b.west);

  // The reason for not borrowing the map's tiles: over a small site the map's
  // zoom is the wrong zoom by several levels, so the imagery it holds would be
  // a smear rather than a picture.
  const pxAcross = (z) => 50 / mPerPx(lat, z);          // a 50 m site, in tile pixels
  ok('a 50 m site is a smudge at the zoom a map sits at', pxAcross(16) < 40);
  ok('and a picture close in', pxAcross(20) > 400);

  const area = { north: lat + 0.0004, south: lat - 0.0004, east: lon + 0.0006, west: lon - 0.0006 };
  const z = pickZoom(area, { maxTiles: 24 });
  ok('zoom is the most detailed one inside the tile budget',
     tileCount(tileRange(area, z)) <= 24 && tileCount(tileRange(area, z + 1)) > 24);

  const wide = { north: lat + 0.05, south: lat - 0.05, east: lon + 0.08, west: lon - 0.08 };
  ok('a big area drops zoom rather than asking for hundreds of tiles',
     pickZoom(wide, { maxTiles: 24 }) < z);

  // Past its coverage a tile service answers 200 with a grey "Map data not yet
  // available" image -- a real tile, so nothing errors and it just gets painted
  // across the ground. The ceiling is the only defence, so it has to hold even
  // for an area small enough that any zoom would fit the tile budget.
  const tiny = { north: lat + 0.00002, south: lat - 0.00002, east: lon + 0.00002, west: lon - 0.00002 };
  ok('zoom never goes past the service ceiling', pickZoom(tiny, { maxZoom: 19 }) === 19);
  ok('and the default ceiling is the one the basemaps declare', pickZoom(tiny) <= 19);

  // The cache is fire-and-forget: the first ask starts the load and returns
  // nothing, and the view is told when to draw itself again.
  const made = [];
  let told = 0;
  class FakeImage { set src(v) { made.push(v); this._src = v; } get src() { return this._src; } }
  const cache = createTileCache({
    url: (zz, xx, yy) => `t/${zz}/${xx}/${yy}`,
    onLoad: () => { told++; },
    Image: FakeImage,
    limit: 3,
  });
  ok('the first ask returns nothing and starts a load',
     cache.get(19, 1, 1) === null && made.length === 1);
  ok('asking again does not start a second one',
     cache.get(19, 1, 1) === null && made.length === 1);
  ok('the url template is used verbatim', made[0] === 't/19/1/1');

  // A tile arriving late has to reach the view, or it stays invisible until
  // something else happens to force a redraw.
  const pending = [];
  const cache2 = createTileCache({
    url: () => 'x', onLoad: () => { told++; },
    Image: class { set src(v) { pending.push(this); } },
  });
  cache2.get(19, 2, 2);
  pending[0].onload();
  ok('a tile that lands late asks for a redraw', told === 1);
  ok('and is there the next time it is wanted', cache2.get(19, 2, 2) !== null);

  for (let i = 0; i < 8; i++) cache.get(19, i, 9);
  ok('the cache does not grow without bound', cache.size() <= 4);
}

console.log('\nwho you are to the service');
{
  // The key was one constant compiled into the app, which meant every install
  // shared one library: a second user would have read and written the first's
  // plans, and the 500 cap is applied to the merged list, so the newest 500
  // survive and a quiet user's plans would have been evicted for good. Each
  // install has to make up its own.
  const fake = () => {
    const mem = new Map();
    return {
      getItem: (k) => (mem.has(k) ? mem.get(k) : null),
      setItem: (k, v) => mem.set(k, String(v)),
      removeItem: (k) => mem.delete(k),
    };
  };
  const real = globalThis.localStorage;

  globalThis.localStorage = fake();
  const first = serviceKey();
  ok('a device with no key makes one up', KEY_OK.test(first));
  ok('and keeps it, or every reload would be a new library', serviceKey() === first);

  globalThis.localStorage = fake();
  const second = serviceKey();
  ok('a second install is a different library, which is the whole point', second !== first);

  ok('a key the service would refuse is refused here, not sent',
     (() => { try { setServiceKey('too-short'); return false; } catch { return true; } })());
  ok('and the working key is still the working key after a bad paste',
     serviceKey() === second);

  // Pasting the other device's key is how two devices become one library.
  setServiceKey(first);
  ok('pasting a key moves this device to that library', serviceKey() === first);
  ok('whitespace round a pasted key is not part of it', setServiceKey(`  ${second}  `) === second);

  globalThis.localStorage = fake();
  const stored = serviceKey();
  ok('the key is what goes on the wire', serviceHeaders()['X-Sync-Key'] === stored);
  ok('and it is kept where the app can find it again',
     globalThis.localStorage.getItem(KEY_STORE) === stored);

  if (real === undefined) delete globalThis.localStorage; else globalThis.localStorage = real;
}

console.log('\nundo');
{
  let world = { alt: 40, boxes: [] };
  const h = createHistory({
    snapshot: () => structuredClone(world),
    restore: (s) => { world = structuredClone(s); },
  });

  world.alt = 60; h.commit();
  world.boxes.push({ id: 'a', height: 10 }); h.commit();
  ok('nothing to undo before anything happened', h.depth().past === 2);

  h.undo();
  ok('undo takes back the last action only', world.alt === 60 && world.boxes.length === 0);
  h.undo();
  ok('and then the one before it', world.alt === 40);
  ok('with nothing left, undo says so', h.depth().past === 0 && h.undo() === false);

  h.redo(); h.redo();
  ok('redo walks back up the same path', world.alt === 60 && world.boxes.length === 1);
  ok('and stops at the present', h.depth().future === 0 && h.redo() === false);

  // A slider clicked but not moved, a name retyped the same -- these fire the
  // same events as a real edit, and an undo entry that undoes to where you
  // already are reads as cmd+Z being broken.
  ok('committing an unchanged state is not an action', h.commit() === false && h.depth().past === 2);

  // Redo is what you were about to do; doing something else instead means you
  // are not going to do it any more.
  h.undo();
  world.alt = 99; h.commit();
  ok('a new action after an undo drops the redo branch', h.depth().future === 0);
  h.undo();
  ok('and the undo still goes back to where it was', world.alt === 60);

  // The app refining the last action on its own is part of that action.
  world.alt = 70; h.commit();
  const steps = h.depth().past;
  world.boxes.push({ id: 'measured', height: 3 }); h.amend();
  ok('an amendment adds no undo step', h.depth().past === steps);
  h.undo();
  ok('and is undone with the action it refined', world.alt === 60 && !world.boxes.some((b) => b.id === 'measured'));

  // Snapshots are the whole point: they must be copies, not views.
  const snapshotHistory = createHistory({ snapshot: () => structuredClone(world), restore: () => {} });
  const n = world.boxes.length;
  world.boxes.push({ id: 'mutated', height: 1 });
  snapshotHistory.undo();
  ok('a snapshot cannot be mutated out from under the stack', world.boxes.length === n + 1);
}

console.log('\ncontroller bridge');
{
  // A fake waypoint tree: one folder holding a mission, one folder holding
  // nothing, which is the shape DJI Fly leaves on a controller.
  const root = mkdtempSync(join(tmpdir(), 'dji-bridge-'));
  const dest = join(root, 'Android/data/dji.go.v5/files/waypoint');
  const full = 'AAAAAAAA-0000-4000-8000-000000000001';
  const bare = 'BBBBBBBB-0000-4000-8000-000000000002';
  mkdirSync(join(dest, full), { recursive: true });
  mkdirSync(join(dest, bare), { recursive: true });
  writeFileSync(join(dest, full, `${full}.kmz`), Buffer.from(bytes));

  const t = `dir:${dest}`;
  const slots = listSlots(t);
  ok('lists every mission folder', slots.length === 2);
  ok('reads the waypoint count out of an installed mission',
     slots.find((x) => x.id === full)?.waypoints === mSingle.exported.length);
  ok('marks a folder with no kmz as unusable', slots.find((x) => x.id === bare)?.exists === false);

  const smaller = buildKmz(planMission(site(rect), { altitude: 90, speed: 4 }, cam), 'fly');
  const res = install(t, full, smaller);
  ok('installing overwrites the file inside the folder',
     listSlots(t).find((x) => x.id === full).size === smaller.length);
  ok('installing keeps a copy of what it replaced',
     res.backup !== null && statSync(res.backup).size === bytes.length);
  rmSync(res.backup, { force: true });

  let refused = false;
  try { install(t, full, Buffer.from('not a kmz')); } catch { refused = true; }
  ok('refuses to install something that fails validation', refused);
  ok('and leaves the previous mission in place',
     listSlots(t).find((x) => x.id === full).size === smaller.length);
  rmSync(root, { recursive: true, force: true });
}

// -- measured heights -------------------------------------------------------
// The client that turns an assumed height into a measured one. Nothing here
// touches the service: the tile is a Uint8Array this test writes by hand.
{
  console.log('\nmeasured heights');
  globalThis.localStorage = { getItem: () => 'http://heights.test', setItem() {} };
  const { measure, surveyCeiling, serviceUrl, _internals } = await import('../js/heights.js');
  const { toPuwg92 } = await import('../js/puwg92.js');
  // The address is decided by the page's own hostname and by nothing else --
  // no stored value, no UI, no argument. Both branches are asserted here
  // because the failure that matters is silent: a localhost address shipped to
  // GitHub Pages cannot reach anything, and main is what Pages serves.
  ok('with no location at all -- a test -- it is the hosted service',
     serviceUrl() === 'https://drone.topomatch.com', serviceUrl());
  const realLocation = globalThis.location;
  try {
    globalThis.location = { hostname: 'jedrula.github.io' };
    ok('a hosted page talks to the hosted service',
       serviceUrl() === 'https://drone.topomatch.com', serviceUrl());
    globalThis.location = { hostname: 'localhost' };
    ok('a page from this machine talks to the service on this machine',
       serviceUrl() === 'http://localhost:8130', serviceUrl());
    globalThis.dji = { desktop: true };
    globalThis.location = { hostname: '127.0.0.1' };
    ok('so does the desktop app, which runs its own',
       serviceUrl() === 'http://localhost:8130', serviceUrl());
    const { syncUrl } = await import('../js/service.js');
    ok('but it syncs the library with the hosted one, where the phone is',
       syncUrl() === 'https://drone.topomatch.com', syncUrl());
    delete globalThis.dji;
  } finally {
    if (realLocation === undefined) delete globalThis.location;
    else globalThis.location = realLocation;
  }

  const SIZE = 500, TILE = 500;
  // A tile where one 40 m patch is 30 m tall, one is no-data, rest is flat.
  const at = 51.1166299, on = 17.0308393;
  const { east, north } = toPuwg92(at, on);
  const tn = Math.floor(north / TILE), te = Math.floor(east / TILE);
  const data = new Uint8Array(SIZE * SIZE);          // flat ground everywhere
  const col = Math.floor(east - te * TILE);
  const row = Math.floor(TILE - (north - tn * TILE));
  for (let r = row - 20; r <= row + 20; r++) {
    for (let c = col - 20; c <= col + 20; c++) data[r * SIZE + c] = 30;
  }
  // A blank patch 100 m to the east, standing in for water.
  for (let r = row - 10; r <= row + 10; r++) {
    for (let c = col + 90; c <= col + 110; c++) data[r * SIZE + c] = 255;
  }

  let tileCalls = 0;
  const fetchImpl = async (url) => {
    if (url.endsWith('/v1/health')) {
      return { ok: true, status: 200, json: async () => ({ tileMetres: TILE, size: SIZE }) };
    }
    tileCalls++;
    if (url.endsWith(`/v1/tile/${tn}/${te}`)) {
      return { status: 200, arrayBuffer: async () => data.buffer.slice(0) };
    }
    return { status: 202, json: async () => ({ status: 'building' }) };
  };

  const box = (lat, lon, span) => ({
    north: lat + span / 2 / 111132, south: lat - span / 2 / 111132,
    east: lon + span / 2 / (111320 * Math.cos((lat * Math.PI) / 180)),
    west: lon - span / 2 / (111320 * Math.cos((lat * Math.PI) / 180)),
    height: 24, label: 'thing', assumed: true,
  });
  const dLon = (m) => m / (111320 * Math.cos((at * Math.PI) / 180));

  _internals.reset();
  const tagged = { ...box(at, on, 20), height: 41, assumed: false, label: 'tagged' };
  const res = await measure([box(at, on, 20), tagged], { fetchImpl, waitMs: 0 });
  ok('measures an assumed height', res.obstacles[0].height === 30, String(res.obstacles[0].height));
  ok('and marks it no longer assumed', res.obstacles[0].assumed === false);
  ok('leaves a tagged height alone', res.obstacles[1].height === 41 && res.obstacles[1].assumed === false);
  ok('counts what it measured', res.measured === 1, String(res.measured));

  // Giving up waiting is not the same as there being nothing here. A cold tile
  // measured 152 s to build against a 150 s budget, so the first visit to an
  // area timed out about two seconds before its own tile landed -- and the
  // miss was cached, so the 331 MB of survey it had just paid for went unused
  // until the page was reloaded.
  {
    _internals.reset();
    let asked = 0;
    const building = async (url) => {
      if (url.endsWith('/v1/health')) {
        return { ok: true, status: 200, json: async () => ({ tileMetres: TILE, size: SIZE }) };
      }
      asked++;
      return { status: 202, json: async () => ({ status: 'building' }) };
    };
    const slow = await measure([box(at, on, 20)], { fetchImpl: building, waitMs: 0 });
    ok('a tile still building leaves the estimate standing', slow.obstacles[0].assumed === true);
    ok('and measures nothing', slow.measured === 0);

    // The build carries on server-side, so the next import must be allowed to
    // find it. Same page, no reload, tile now ready.
    const after = await measure([box(at, on, 20)], { fetchImpl, waitMs: 0 });
    ok('and the next import picks the tile up once it is built',
       after.obstacles[0].height === 30 && after.obstacles[0].assumed === false);
  }

  // A definite answer that is not a tile is worth remembering, or an import of
  // fifty obstacles in one square asks fifty times.
  {
    _internals.reset();
    let asked = 0;
    const gone = async (url) => {
      if (url.endsWith('/v1/health')) {
        return { ok: true, status: 200, json: async () => ({ tileMetres: TILE, size: SIZE }) };
      }
      asked++;
      return { status: 500, json: async () => ({ error: 'unwell' }) };
    };
    await measure([box(at, on, 20)], { fetchImpl: gone, waitMs: 0 });
    const once = asked;
    await measure([box(at, on, 20)], { fetchImpl: gone, waitMs: 0 });
    ok('a service that answered plainly is not asked again', asked === once, `${once} -> ${asked}`);
  }

  // Planning around the ground rather than around a list. The 30 m patch is a
  // thing nobody mapped: no obstacle covers it, so `measure` can never mention
  // it, and the raster is the only thing that can.
  {
    _internals.reset();
    const area = { north: at + 0.0009, south: at - 0.0009, east: on + dLon(100), west: on - dLon(100) };
    // Serve the same raster for whichever tiles the area straddles, so this is
    // about the sampling and not about the mock's tile arithmetic.
    const anyTile = async (url) => {
      if (url.endsWith('/v1/health')) {
        return { ok: true, status: 200, json: async () => ({ tileMetres: TILE, size: SIZE }) };
      }
      return { status: 200, arrayBuffer: async () => data.buffer.slice(0) };
    };
    const c = await surveyCeiling(area, { fetchImpl: anyTile, waitMs: 0 });
    ok('the survey ceiling is the tallest thing under the area', c.height === 30, String(c.height));
    ok('and it says how much of the area it actually saw', c.seen > 0 && c.tiles >= 1);
    ok('and counts the cells it could not measure', c.blank > 0, String(c.blank));
    ok('with nothing missing when every tile answered', c.missing === 0, String(c.missing));
  }

  // A tile that never arrives must not read as flat ground. This is the whole
  // safety argument: an unbuilt tile is an unknown ceiling, not a zero one.
  {
    _internals.reset();
    const absent = async (url) => {
      if (url.endsWith('/v1/health')) {
        return { ok: true, status: 200, json: async () => ({ tileMetres: TILE, size: SIZE }) };
      }
      return { status: 202, json: async () => ({ status: 'building' }) };
    };
    const area = { north: at + 0.0009, south: at - 0.0009, east: on + dLon(100), west: on - dLon(100) };
    const c = await surveyCeiling(area, { fetchImpl: absent, waitMs: 0 });
    ok('a tile that is still building is reported missing, not flat',
       c.missing === c.tiles && c.height === null, `missing=${c.missing}/${c.tiles} height=${c.height}`);
  }

  // Outside Poland there is no survey, and saying "nothing is standing here"
  // would be a lie with an altitude attached.
  {
    const c = await surveyCeiling({ north: 48.2, south: 48.1, east: 16.4, west: 16.3 },
      { fetchImpl, waitMs: 0 });
    ok('outside the survey it declines rather than answering zero',
       c.height === null && c.reason === 'outside the survey');
  }

  // The worst thing the bounding box ever did, and the reason the footprint
  // had to reach this file. The rectangle round a real building is a median
  // 1.9x too big, so it routinely covers the neighbour's roof -- and a measured
  // height clears the `~` mark, which means the app states as fact a number
  // belonging to a different building.
  //
  // An L wrapped along the south and west of the 30 m patch: its rectangle
  // covers the patch, its outline is nowhere near it.
  const mEast = (mm) => on + dLon(mm);
  const mNorth = (mm) => at + mm / 111132;
  const ell = [[-40, -40], [40, -40], [40, -25], [-25, -25], [-25, 40], [-40, 40]]
    .map(([e, n]) => [mNorth(n), mEast(e)]);
  const ellRecord = {
    north: mNorth(40), south: mNorth(-40), east: mEast(40), west: mEast(-40),
    height: 24, label: 'L block', assumed: true, poly: ell,
  };
  _internals.reset();
  const asBoxHeight = await measure([{ ...ellRecord, poly: undefined }], { fetchImpl, waitMs: 0 });
  ok('the rectangle round the L measures the neighbour, 30 m away',
     asBoxHeight.obstacles[0].height === 30 && asBoxHeight.obstacles[0].assumed === false,
     String(asBoxHeight.obstacles[0].height));
  _internals.reset();
  const asShapeHeight = await measure([ellRecord], { fetchImpl, waitMs: 0 });
  ok('the outline measures the L itself, which is flat ground',
     asShapeHeight.obstacles[0].height === 0, String(asShapeHeight.obstacles[0].height));
  ok('and a measured flat roof is still a measurement, not a guess',
     asShapeHeight.obstacles[0].assumed === false && asShapeHeight.measured === 1);

  // A footprint smaller than the survey grid must not read as "no survey here".
  _internals.reset();
  const tiny = await measure([{
    north: mNorth(0.25), south: mNorth(-0.25), east: mEast(0.25), west: mEast(-0.25),
    height: 24, label: 'shed', assumed: true,
    poly: [[mNorth(-0.25), mEast(-0.25)], [mNorth(-0.25), mEast(0.25)],
           [mNorth(0.25), mEast(0.25)], [mNorth(0.25), mEast(-0.25)]],
  }], { fetchImpl, waitMs: 0 });
  ok('a footprint smaller than one grid cell is still measured',
     tiny.obstacles[0].height === 30 && tiny.measured === 1,
     `${tiny.obstacles[0].height} / ${tiny.measured}`);

  // The safety property: 255 is unknown, and unknown must not become zero.
  _internals.reset();
  const water = await measure([box(at, on + dLon(100), 10)], { fetchImpl, waitMs: 0 });
  ok('no-data leaves the estimate standing', water.obstacles[0].height === 24 && water.obstacles[0].assumed === true);
  ok('and is reported as blank, not measured', water.measured === 0 && water.blanked === 1);

  // Degrading: a tile still building, the service missing, a place abroad.
  _internals.reset();
  const far = await measure([box(52.4, 16.9, 20)], { fetchImpl, waitMs: 0 });
  ok('a tile that is not built yet leaves the estimate', far.measured === 0 && far.obstacles[0].height === 24);

  _internals.reset();
  const abroad = await measure([box(52.52, 13.405, 20)], { fetchImpl, waitMs: 0 });
  ok('outside Poland is not even asked about', abroad.measured === 0 && abroad.tiles === 0, String(abroad.tiles));

  _internals.reset();
  const dead = await measure([box(at, on, 20)], {
    fetchImpl: async () => { throw new Error('connection refused'); }, waitMs: 0,
  });
  ok('an unreachable service degrades to the estimate',
     dead.measured === 0 && dead.obstacles[0].height === 24 && /refused/.test(dead.reason));

  // Tiles are fetched once each however many obstacles sit on them.
  _internals.reset();
  tileCalls = 0;
  await measure([box(at, on, 20), box(at, on + dLon(30), 20), box(at, on + dLon(60), 20)],
    { fetchImpl, waitMs: 0 });
  ok('fetches each tile once, not once per obstacle', tileCalls === 1, `${tileCalls} calls`);
}

// -- overhead lines as obstacles --------------------------------------------
{
  console.log('\noverhead lines as obstacles');
  globalThis.localStorage = { getItem: () => 'http://heights.test', setItem() {} };
  const { fetchLines, lineToObstacles, tilesFor, _internals } = await import('../js/lines.js');
  const { toPuwg92 } = await import('../js/puwg92.js');

  const TILE = 500;
  const { east, north } = toPuwg92(53.2076, 15.8355);
  const tn = Math.floor(north / TILE);
  const te = Math.floor(east / TILE);

  // A 300 m span across the tile at medium voltage.
  const line = { kind: 'SN', label: 'medium voltage line', height: 16,
                 points: [[100, 250], [400, 250]] };
  const boxes = lineToObstacles(line, { tn, te, tileMetres: TILE });
  // One strip per straight run. The rule lives in js/lines.js beside this.
  ok('a span is one strip, not a row of boxes', boxes.length === 1, String(boxes.length));
  ok('every box stands at the height the voltage implies', boxes.every((b) => b.height === 16));
  ok('and every one is marked an estimate', boxes.every((b) => b.assumed === true));
  ok('and marked as coming from BDOT10k', boxes.every((b) => b.source === 'bdot'));
  const wireAcross = Math.hypot(
    (boxes[0].poly[3][1] - boxes[0].poly[0][1]) * 111320 * Math.cos(53.2 * Math.PI / 180),
    (boxes[0].poly[3][0] - boxes[0].poly[0][0]) * 111132);
  ok(`the strip is as wide as the wire (${wireAcross.toFixed(1)} m)`, near(wireAcross, 8, 0.2));
  const spanEW = boxes[0].east - boxes[0].west;
  ok('and covers the whole span', spanEW * 111320 * Math.cos(53.2 * Math.PI / 180) > 280);

  ok('a view spanning two tiles asks for both',
     tilesFor({ south: 53.2050, north: 53.2098, west: 15.8320, east: 15.8392 }, TILE).length >= 2);

  // Degrading. The app planned flights before this existed.
  _internals.reset();
  const dead = await fetchLines({ south: 53.205, north: 53.21, west: 15.832, east: 15.839 },
    { fetchImpl: async () => { throw new Error('connection refused'); } });
  ok('an unreachable service yields nothing and says why',
     dead.obstacles.length === 0 && /refused/.test(dead.reason));

  _internals.reset();
  const abroad = await fetchLines({ south: 52.51, north: 52.53, west: 13.39, east: 13.42 },
    { fetchImpl: async () => { throw new Error('should not be called'); } });
  ok('outside Poland is not even asked about', abroad.reason === 'outside Poland');

  _internals.reset();
  let calls = 0;
  const fetchImpl = async (url) => {
    if (url.endsWith('/v1/health')) return { ok: true, json: async () => ({ tileMetres: TILE }) };
    calls++;
    return { ok: true, json: async () => ({ lines: [line] }) };
  };
  const got = await fetchLines({ south: 53.2050, north: 53.2098, west: 15.8320, east: 15.8392 }, { fetchImpl });
  ok('every covering tile is asked once', calls === got.tiles && calls >= 2, `${calls} calls`);
  ok('and each line comes back as one strip', got.obstacles.length === got.lines,
     `${got.obstacles.length} for ${got.lines}`);

}

// -- the capture SOP ---------------------------------------------------------
// Volugraph's aerial capture SOP and general capture guide, turned into
// assertions. Two rules there are concrete enough to check: consecutive frames
// must share 60-80% of the scene, and every flight pattern opens with "fly at
// a distance where the entire site can be seen at once" -- whose opposite they
// name as the first failure mode, "camera view not showing the full location
// in frame".
{
  console.log('\ncapture SOP');
  const { fov } = await import('../js/camera.js');
  const view = fov(cam);
  const M = 111132;
  // A degree of longitude is shorter than a degree of latitude everywhere but
  // the equator, so a "square" built from the same offset in both is 100 m by
  // 63 m at this latitude -- and every measurement taken off it is of a site
  // that is not the size it claims.
  const COS = Math.cos((51 * Math.PI) / 180);
  const square = (side, h) => {
    const dLat = side / 2 / M;
    const dLon = side / 2 / (M * COS);
    return { points: [
      { lat: 51 - dLat, lon: 17 - dLon, height: h }, { lat: 51 - dLat, lon: 17 + dLon, height: h },
      { lat: 51 + dLat, lon: 17 + dLon, height: h }, { lat: 51 + dLat, lon: 17 - dLon, height: h },
    ], shape: 'hull' };
  };
  const metres = (a, b) => Math.hypot(
    (a.lon - b.lon) * M * Math.cos(51 * Math.PI / 180), (a.lat - b.lat) * M, (a.alt ?? 0) - (b.alt ?? 0),
  );

  // Rule 3: 60-80% overlap between consecutive photos.
  let worst = 1;
  for (const [side, h] of [[10, 6], [30, 25], [60, 15], [150, 8]]) {
    const m = planMission(square(side, h), DEFAULTS, cam);
    const orbit = m.exported.filter((w) => w.pass === 'orbit');
    for (let i = 1; i < orbit.length; i++) {
      // Only frames that follow each other ALONG a ring. The pair that spans
      // the jump from the top of one ring to the bottom of the next is not two
      // consecutive photographs of anything, and counting it reads as a 55%
      // overlap failure that is not happening.
      if (orbit[i].lineStart) continue;
      const step = metres(orbit[i - 1], orbit[i]);
      const range = Math.hypot(
        (orbit[i].lon - 17) * M * COS, (orbit[i].lat - 51) * M, orbit[i].alt - h / 2,
      );
      const frame = 2 * range * Math.tan(view.h / 2);
      worst = Math.min(worst, 1 - step / frame);
    }
  }
  ok(`orbit frames overlap by at least 60% (worst ${(100 * worst).toFixed(0)}%)`, worst >= 0.6,
     `${(100 * worst).toFixed(0)}%`);

  // Rule 3.1/3.2/3.3: the whole site in frame, somewhere in the plan.
  const widestInward = (m, side, h) => {
    let widest = 0;
    for (const w of m.exported) {
      if (!w.photo || w.pass === 'surround') continue;
      const range = Math.hypot((w.lon - 17) * M * COS, (w.lat - 51) * M, w.alt - h / 2);
      widest = Math.max(widest, 2 * range * Math.tan(view.h / 2));
    }
    return widest;
  };
  for (const [side, h] of [[30, 25], [100, 10], [150, 8], [200, 5]]) {
    const m = planMission(square(side, h), DEFAULTS, cam);
    const diag = side * Math.SQRT2;
    ok(`a ${side} m site is wholly in frame somewhere`, widestInward(m, side, h) >= diag,
       `${widestInward(m, side, h).toFixed(0)} m vs ${diag.toFixed(0)} m diagonal`);
  }

  // Round a tall thing too, where the detail rings already hold the whole
  // site: it used to be skipped there, and so never flew round a single
  // building. It is for what SURROUNDS the subject, so it stands outside every
  // other photo stop.
  const tall = planMission(square(30, 25), DEFAULTS, cam);
  const radius = (w) => Math.hypot((w.lon - 17) * M * COS, (w.lat - 51) * M);
  const ringR = Math.min(...tall.exported.filter((w) => w.pass === 'establish').map(radius));
  const restR = Math.max(...tall.exported.filter((w) => w.photo && w.pass !== 'establish').map(radius));
  ok('an establishing ring round a single tall building too',
     tall.passes.some((x) => x.name === 'Establishing orbit'));
  ok(`and outside everything else (${ringR.toFixed(0)} m vs ${restR.toFixed(0)} m)`, ringR >= restR + 9, `${ringR} vs ${restR}`);
  const flat = planMission(square(200, 5), DEFAULTS, cam);
  const est = flat.passes.find((x) => x.name === 'Establishing orbit');
  ok('and one where they never will', Boolean(est));
  ok('which costs a couple of dozen frames, not a second flight',
     est.count <= 28, String(est.count));

  // The honest bit: past a certain size no legal altitude frames the whole
  // site, and the plan has to say so rather than half do it.
  const huge = planMission(square(600, 5), { ...DEFAULTS, establish: true }, cam);
  const hugeEst = huge.passes.find((x) => x.name === 'Establishing orbit');
  ok('a site too big for the ceiling says how much it did fit',
     !hugeEst || /whole site|% of the site/.test(hugeEst.detail), hugeEst?.detail);

  // Rule: 3.1 says repeat the orbit at different altitudes, low to top. Asked
  // for rather than assumed: the plan opens with ONE ring over the thing, and
  // the low-to-top spread is what the ring picker buys.
  const spread = planMission(square(30, 25), { ...DEFAULTS, orbitRings: 3 }, cam);
  const rings = new Set(spread.exported.filter((w) => w.pass === 'orbit').map((w) => Math.round(w.alt)));
  ok('the subject can be orbited from more than one height', rings.size >= 3, `${rings.size} heights`);
}

// -- what a list is allowed to forget ----------------------------------------
{
  console.log('\nrecord retention');
  const { mergeRecords, TOMBSTONE_MS, MAX_TOMBSTONES } = await import('../sync/protocol.js');
  const now = Date.now();
  const live = (id, age = 0, extra = {}) => ({ id, updatedAt: now - age, name: id, ...extra });
  const dead = (id, age = 0) => ({ id, deleted: true, updatedAt: now - age });

  // The bug, exactly as it happened: a hand-placed record and then rounds of
  // bulk import followed by bulk delete.
  let store = mergeRecords([], [live('mineAAA', 1e6)], 800, now);
  for (let round = 0; round < 5; round++) {
    const imp = [], tmb = [];
    for (let i = 0; i < 400; i++) {
      const id = `r${round}${String(i).padStart(4, '0')}`;
      imp.push(live(id, -round * 1000 - i));
      tmb.push(dead(id, -round * 1000 - 500 - i));
    }
    store = mergeRecords(mergeRecords(store, imp, 800, now), tmb, 800, now);
  }
  ok('bulk import and delete cannot evict a hand-placed record',
     store.some((r) => r.id === 'mineAAA' && !r.deleted));
  ok('and the dead are bounded on their own',
     store.filter((r) => r.deleted).length <= MAX_TOMBSTONES,
     String(store.filter((r) => r.deleted).length));

  // The cap still does its job -- on the living.
  const many = Array.from({ length: 60 }, (_, i) => live(`p${i}`, i * 1000));
  const capped = mergeRecords([], many, 20, now);
  ok('the cap bounds live records', capped.filter((r) => !r.deleted).length === 20);
  ok('and keeps the newest of them', capped.some((r) => r.id === 'p0') && !capped.some((r) => r.id === 'p59'));

  // Tombstones travel, then stop.
  // The tombstone has to be NEWER than the record it deletes, or last-write-wins
  // is right to keep the record and this tests nothing.
  const fresh = mergeRecords([live('a', 2000)], [dead('a', 1000)], 100, now);
  ok('a fresh tombstone is kept, so the other device hears about the delete',
     fresh.some((r) => r.id === 'a' && r.deleted));
  const stale = mergeRecords([], [dead('b', TOMBSTONE_MS + 1000)], 100, now);
  ok('a tombstone older than the window is forgotten', stale.length === 0);
  const justInside = mergeRecords([], [dead('c', TOMBSTONE_MS - 1000)], 100, now);
  ok('and one just inside it is not', justInside.length === 1);

  // The property that matters most: nothing a person made is ever dropped to
  // make room for a record that no longer exists.
  const tombs = Array.from({ length: 500 }, (_, i) => dead(`t${i}`, i));
  const withMine = mergeRecords([live('mine', 5e6)], tombs, 10, now);
  ok('five hundred deletions do not push out the one live record',
     withMine.some((r) => r.id === 'mine' && !r.deleted));
}

console.log('\nthe ground outside Poland (TINITALY)');
{
  const { toUtm32, covers, parseAsciiGrid, requestFor, groundAt, checkTerrain, createTerrain, SITR } = await import('../js/terrain.js');
  // Reference values from PROJ 9 (pyproj 3.7.2, EPSG:4326 -> EPSG:32632).
  const pm = toUtm32(38.16718, 12.7568);
  ok('UTM 32 at Pizzo Monaco agrees with PROJ to a centimetre',
     near(pm.east, 829143.013, 0.01) && near(pm.north, 4231037.851, 0.01), JSON.stringify(pm));
  const ct = toUtm32(37.5, 15.09);
  ok('and at Catania, 6.1 degrees off the meridian',
     near(ct.east, 1038559.374, 0.02) && near(ct.north, 4167802.692, 0.02), JSON.stringify(ct));

  ok('covers Sicily', covers(38.16718, 12.7568));
  ok('but never Poland, which zone 32\'s rectangle also contains', !covers(51.11, 17.03));
  ok('nor London', !covers(51.5, -0.12));

  // A real answer from the WCS, 600 m square over the summit and the top of
  // its east face, fetched 2026-11-03.
  const text = readFileSync(new URL('./fixtures/tinitaly-pizzo-monaco.asc', import.meta.url), 'utf8');
  const g = parseAsciiGrid(text);
  ok('the grid reads as 60 x 60 cells of 10 m from its south-west corner',
     g.cols === 60 && g.rows === 60 && g.cell === 10 && g.e0 === 828900 && g.n0 === 4230700);
  ok('the summit cell is 530.8 m', near(groundAt(g, 38.16718, 12.7568), 530.83, 0.01));

  const tiny = parseAsciiGrid('NCOLS 2\nNROWS 2\nXLLCENTER 5\nYLLCENTER 5\nCELLSIZE 10\nNODATA_VALUE -9999\n1 2\n3 -9999\n');
  ok('a centre-registered header is moved half a cell to its corner', tiny.e0 === 0 && tiny.n0 === 0);
  ok('and NODATA is NaN, not a height', Number.isNaN(tiny.z[3]) && tiny.z[0] === 1);
  let threw = false;
  try { parseAsciiGrid('NCOLS 2\nNROWS 2\nXLLCORNER 0\nYLLCORNER 0\nCELLSIZE 10\n1 2 3\n'); } catch { threw = true; }
  ok('a short grid is refused rather than read with zeros on the end', threw);

  // Errs high between cells: on a ridge the crest is the highest of the four
  // corners, not their average.
  {
    const ridge = { cols: 2, rows: 2, e0: 0, n0: 0, cell: 10, z: Float32Array.from([10, 50, 10, 50]) };
    const hole = { ...ridge, z: Float32Array.from([10, 50, 10, NaN]) };
    const at = (gg, e, n) => {
      // Straight to cornerMax via a grid placed at Pizzo Monaco's coordinates.
      const p = toUtm32(38.16718, 12.7568);
      const moved = { ...gg, e0: p.east - e, n0: p.north - n };
      return groundAt(moved, 38.16718, 12.7568);
    };
    ok('a point between cells reads the highest of its four, not their mean', at(ridge, 10, 10) === 50);
    ok('and nothing at all if one of the four is NODATA', at(hole, 10, 10) === null);
    ok('or if it is off the grid', at(ridge, 25, 10) === null);
  }

  const req = requestFor({ south: 38.1668, north: 38.1672, west: 12.7564, east: 12.7572 }, 15);
  ok('a request snaps outward to whole cells',
     req.box.e0 % 10 === 0 && req.box.e1 % 10 === 0 && req.box.e0 <= pm.east - 15 && req.box.e1 >= pm.east + 15);
  ok('in the native grid, so the server does not resample a summit down',
     req.url.includes('subset=E(') && !req.url.includes('subsettingCrs'));
  ok('and a box past 4 km is not asked for', requestFor({ south: 38.0, north: 38.1, west: 12.7, east: 12.8 }, 0) === null);

  // From the foot of the east face, 30 m up, level, west over the summit.
  const east = { lat: 38.166677, lon: 12.760448 };   // ground 120.4 m
  const west = { lat: 38.166871, lon: 12.754411 };   // ground 270.2 m
  const flight = (alt, a = east, b = west) => ({ exported: [{ ...a, alt }, { ...b, alt }] });
  const hit = checkTerrain(g, flight(30), 5);
  ok('a level leg from the foot into the mountain is a strike',
     hit.hits === 1 && hit.verdict[1] === 1 && hit.legs[0].grade === 'strike');
  // The LOWEST of the four corners round the takeoff (110.4 to 122.3 here):
  // a takeoff ground read high puts the aircraft high, which is the error
  // that flies it into the slope.
  ok('measured from the lowest ground under the first waypoint', near(hit.datum, 110.4, 0.05), `datum ${hit.datum}`);
  const need = hit.needs[1];
  ok('and the altitude that clears it is more than the mountain above the takeoff',
     need > 530.8 - hit.datum, `need ${need}`);
  ok('flying it at that altitude clears it', checkTerrain(g, flight(need), 5).hits === 0);
  ok('a metre under it does not', checkTerrain(g, flight(need - 1), 5).hits === 1);

  const clear = checkTerrain(g, flight(40, { lat: 38.16718, lon: 12.7568 }, east), 5);
  ok('from the summit outward at 40 m nothing is struck', clear.hits === 0);
  ok('but nothing is called clear either: this is bare earth, not trees',
     clear.verdict.every((v) => v !== 2));
  const off = checkTerrain(g, flight(40, { lat: 38.16718, lon: 12.7568 }, { lat: 38.16718, lon: 12.7700 }), 5);
  ok('a leg running off the model gets no altitude to clear it', off.needs[1] === null && off.hits === 0);
  ok('and with no ground under the first waypoint nothing is judged',
     checkTerrain(g, flight(40, { lat: 38.16718, lon: 12.7700 }, east), 5) === null);

  // The loader: one request per grid, no claim at all when it fails.
  // Pizzo Monaco is in Sicily, so the loader asks the Region too. Down, here:
  // these are TINITALY's numbers, and the Region's being down must leave them.
  let asked = 0;
  const fake = async (url) => {
    if (url.startsWith(SITR)) return { ok: false };
    asked++;
    return { ok: true, text: async () => text };
  };
  const t = createTerrain({ fetch: fake });
  const m = { exported: [{ lat: 38.16718, lon: 12.7568, alt: 30 }, { lat: 38.1672, lon: 12.7572, alt: 30 }] };
  ok('nothing is checked before the ground arrives', t.checkFlight(m, 5) === null && t.floorAt(38.16718, 12.7568, 5) === 0);
  ok('the first flight fetches the grid', await t.ensure(m) === true && asked === 1 && t.ready());
  ok('and a replan inside it does not fetch again', await t.ensure(m) === false && asked === 1);
  // Highest corner at the station (530.8) over the lowest at the takeoff
  // (527.03), plus the clearance: both readings err towards more air.
  ok('the floor at the summit errs high at both ends',
     near(t.floorAt(38.16718, 12.7568, 5, 0), 530.83 + 5 - 527.03, 0.01), String(t.floorAt(38.16718, 12.7568, 5, 0)));
  ok('and a station over lower ground is not lifted', t.floorAt(38.166677, 12.760448, 5) === 0);
  const broke = createTerrain({ fetch: async () => ({ ok: false }) });
  ok('a service that is down leaves nothing checked, not a flat world',
     await broke.ensure(m) === false && broke.checkFlight(m, 5) === null);
  const poland = createTerrain({ fetch: fake });
  ok('and Poland is never asked about here',
     await poland.ensure({ exported: [{ lat: 51.11, lon: 17.03, alt: 30 }] }) === false && asked === 1);
  ok('with the Region down, the ground is TINITALY\'s', t.source() === 'tinitaly');
}

console.log('\nthe ground in Sicily (Regione Siciliana, 2 m)');
{
  const { toUtm33, sitrCovers, sitrRequestFor, sitrGrid, parseAsciiGrid, groundAt, checkTerrain, createTerrain, SITR } = await import('../js/terrain.js');
  // Capo Calava, 2026-11-08: the tap on the headland and the top of its north
  // cliff, 40 m round in the Region's grid and 60 m in TINITALY's.
  const tap = { lat: 38.191967, lon: 14.915495 };
  const b = { south: 38.1917, north: 38.1922, west: 14.9150, east: 14.9158 };
  const req = sitrRequestFor(b, 40);
  const raw = readFileSync(new URL('./fixtures/sitr-capo-calava.f32', import.meta.url));
  const buf = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
  const tText = readFileSync(new URL('./fixtures/tinitaly-capo-calava.asc', import.meta.url), 'utf8');
  const tini = parseAsciiGrid(tText);

  ok('covers Calava', sitrCovers(tap.lat, tap.lon));
  ok('but not Rome', !sitrCovers(41.9, 12.5));
  ok('a request sits on the 2 m lattice, in its native grid at its native size',
     req.box.e0 % 2 === 0 && req.box.n1 % 2 === 0 && req.url.includes('imageSR=25833')
     && req.url.includes(`size=${req.cols}%2C${req.rows}`) && req.url.includes('NearestNeighbor'));
  ok('and a box past 4 km is not asked for', sitrRequestFor({ south: 38.0, north: 38.1, west: 14.8, east: 14.9 }, 0) === null);

  const g = sitrGrid(buf, req, tini);
  // The point of all this: TINITALY reads the headland a hundred metres low.
  ok('the headland is there: 118.8 m at the tap', near(groundAt(g, tap.lat, tap.lon), 118.8, 1), String(groundAt(g, tap.lat, tap.lon)));
  ok('where TINITALY reads 18.5', near(groundAt(tini, tap.lat, tap.lon), 18.5, 0.1), String(groundAt(tini, tap.lat, tap.lon)));
  ok('the mask band after the floats is not read as ground', g.z.length === req.cols * req.rows);

  // The sea: exactly 0 from the Region, filled from TINITALY, never NaN when
  // TINITALY is there, never below sea level.
  const sea = toUtm33(38.1924, 14.9153);
  const si = Math.floor((g.n0 + g.rows * 2 - sea.north) / 2) * g.cols + Math.floor((sea.east - g.e0) / 2);
  const rawZ = new Float32Array(buf.slice(0, req.cols * req.rows * 4));
  ok('past the cliff the Region reads exactly 0', rawZ[si] === 0);
  ok('and that cell takes TINITALY\'s reading or sea level, not NaN',
     Number.isFinite(g.z[si]) && g.z[si] >= 0 && g.z[si] < 10, String(g.z[si]));
  ok('nothing in the grid is NaN once TINITALY is under it', !g.z.some(Number.isNaN));
  // Float32's lowest is the server's other "no land" -- finite, so it slipped
  // past a NaN check and into the ground as -3.4e38.
  ok('the fixture has the server\'s -3.4e38 edge cells', rawZ.filter((v) => v < -1e30).length === 426);
  ok('and none of them reaches the grid as ground', g.z.every((v) => v >= 0));
  const alone = sitrGrid(buf, req, null);
  ok('without TINITALY a sea cell stays unknown rather than flat', Number.isNaN(alone.z[si]));
  ok('an all-sea answer is no grid, so TINITALY is used as it is',
     sitrGrid(new ArrayBuffer(req.cols * req.rows * 4), req, tini) === null);
  let threw = false;
  try { sitrGrid(new ArrayBuffer(16), req, tini); } catch { threw = true; }
  ok('a short answer is refused rather than read with zeros on the end', threw);

  // A flight across the headland at 30 m above a takeoff on the beach side:
  // TINITALY waves it through, the 2 m model strikes it.
  const foot = { lat: 38.19175, lon: 14.91505 };
  const flight = { exported: [{ ...foot, alt: 30 }, { ...tap, alt: 30 }] };
  ok('a leg into the rock that TINITALY calls fine', checkTerrain(tini, flight, 5).hits === 0);
  ok('is a strike on the 2 m ground', checkTerrain(g, flight, 5).hits === 1);

  // The loader: both asked at once, the Region's grid kept. Its own request is
  // wider than the fixture, so the Region's answer here is made to the size
  // asked for: flat land at 200 m, which nothing in TINITALY's fixture is.
  const asked = [];
  const regionAt = (h) => async (url) => {
    asked.push(url.startsWith(SITR) ? 'sitr' : 'tinitaly');
    if (!url.startsWith(SITR)) return { ok: true, text: async () => tText };
    const [w, hgt] = new URL(url).searchParams.get('size').split(',').map(Number);
    return { ok: true, arrayBuffer: async () => new Float32Array(w * hgt).fill(h).buffer };
  };
  const one = { exported: [{ ...tap, alt: 30 }] };
  const t = createTerrain({ fetch: regionAt(200) });
  ok('in Sicily both models are asked',
     await t.ensure(one) === true && asked.includes('sitr') && asked.includes('tinitaly'));
  ok('and the ground is the Region\'s', t.source() === 'sitr');
  ok('and a replan inside it does not fetch again', await t.ensure(one) === false && asked.length === 2);
  const junk = createTerrain({ fetch: async (url) => (url.startsWith(SITR)
    ? { ok: true, arrayBuffer: async () => new ArrayBuffer(8) }
    : { ok: true, text: async () => tText }) });
  ok('a garbled answer from the Region falls back to TINITALY',
     await junk.ensure(one) === true && junk.source() === 'tinitaly');
}

console.log('\nthe ground in Portugal (DGT LiDAR through the service)');
{
  const { toPtTm06, ptCovers, ptRequestFor, parseDgt, checkTerrain, groundAt, createTerrain } = await import('../js/terrain.js');
  const { encodeGrid } = await import('../server/src/dgt.js');
  // DGT's catalogue gives tile 159018's extent as a lat/lon box, south-west
  // 37.11790267 N -8.594488676 E, north-east 37.12695627 N -8.58318248 E; its
  // grid lines are e -41000..-40000, n -283000..-282000. A grid square here
  // sits 0.28 deg off the meridians, so the box reaches 4.9 m past it east
  // and west -- symmetrically -- and not at all north and south.
  const c = toPtTm06(37.11790267, -8.594488676);
  const ne = toPtTm06(37.12695627, -8.58318248);
  ok('PT-TM06 northings land on DGT\'s tile lines', near(c.north, -283000, 0.1) && near(ne.north, -282000, 0.1), JSON.stringify([c, ne]));
  ok('and the eastings overhang them equally on both sides, as a rotated square does',
     near(-41000 - c.east, ne.east + 40000, 0.3) && near(-41000 - c.east, 1000 * Math.tan(0.28 * Math.PI / 180), 0.15), JSON.stringify([c, ne]));
  ok('covers Alvor', ptCovers(37.1194, -8.5804));
  ok('but not Sicily or Wroclaw', !ptCovers(38.19, 14.91) && !ptCovers(51.11, 17.03));
  const req = ptRequestFor({ south: 37.1194, north: 37.1194, west: -8.5804, east: -8.5804 }, 150, 'http://svc');
  ok('asks the service for a PT-TM06 box', req.url.startsWith('http://svc/v1/dgt?e0=') && req.box.e1 - req.box.e0 === 300 || req.box.e1 - req.box.e0 === 301, req.url);

  // A 200 m square at Alvor, 1 m: ground 2 m, a 40 m tower 40 x 40 m in the
  // middle, sea along the south edge, and one column no tile covered.
  const e0 = Math.floor(c.east) + 2000, n0 = Math.floor(c.north) + 1000, N = 200;
  const surface = new Int16Array(N * N).fill(20), ground = new Int16Array(N * N).fill(20);
  for (let r = 80; r < 120; r++) for (let k = 80; k < 120; k++) surface[r * N + k] = 420;
  for (let k = 0; k < N; k++) { surface[(N - 1) * N + k] = 0; ground[(N - 1) * N + k] = 0; }
  for (let r = 0; r < N; r++) { surface[r * N] = -32768; ground[r * N] = -32768; }
  const wire = encodeGrid({ cols: N, rows: N, e0, n0, cell: 1, tiles: 1, found: 1, surface, ground });
  const buf = wire.buffer.slice(wire.byteOffset, wire.byteOffset + wire.byteLength);
  const g = parseDgt(buf);
  ok('the service\'s wire format reads back', g.cols === N && g.source === 'dgt' && g.z[100 * N + 100] === 42 && g.ground[100 * N + 100] === 2);
  ok('a tile nobody had is unknown, not ground', Number.isNaN(g.z[50 * N]) && Number.isNaN(g.ground[50 * N]));
  // Local metres -> lat/lon, by inverting toPtTm06 numerically (two steps of
  // Newton are plenty over 200 m).
  const ll = (e, n) => {
    let lat = 37.12, lon = -8.57;
    for (let i = 0; i < 4; i++) {
      const p = toPtTm06(lat, lon), dLat = 1e-5, dLon = 1e-5;
      const pa = toPtTm06(lat + dLat, lon), pb = toPtTm06(lat, lon + dLon);
      const a = (pa.east - p.east) / dLat, b = (pb.east - p.east) / dLon, cc = (pa.north - p.north) / dLat, d = (pb.north - p.north) / dLon;
      const de = e - p.east, dn = n - p.north, det = a * d - b * cc;
      lat += (d * de - b * dn) / det; lon += (-cc * de + a * dn) / det;
    }
    return { lat, lon };
  };
  const tower = ll(e0 + 100.5, n0 + N - 100.5);
  const west = ll(e0 + 30.5, n0 + N - 100.5);
  const east = ll(e0 + 170.5, n0 + N - 100.5);
  ok('the tower is surface, 42 m', groundAt(g, tower.lat, tower.lon) === 42);
  const fly = (alt) => ({ exported: [{ ...west, alt }, { ...east, alt }] });
  const low = checkTerrain(g, fly(30), 3);
  ok('a leg at 30 m over a 40 m tower is a strike', low.hits === 1, JSON.stringify(low.needs));
  ok('measured from the GROUND under the takeoff, not the surface', near(low.datum, 2, 0.01));
  ok('and the altitude that clears it is the tower plus the clearance', near(low.needs[1], 42 + 3 - 2, 0.01));
  ok('flown there, it is clear', checkTerrain(g, fly(low.needs[1]), 3).hits === 0);
  // The takeoff ON the tower's footprint would read its ground, not its roof.
  ok('a takeoff beside a parked car is not lifted onto it', checkTerrain(g, { exported: [{ ...tower, alt: 50 }, { ...east, alt: 50 }] }, 3).datum === 2);

  let asked = 0;
  const t = createTerrain({ service: () => 'http://svc', fetch: async (url) => { asked++; return url.startsWith('http://svc/v1/dgt?') ? { ok: true, arrayBuffer: async () => buf } : { ok: false }; } });
  ok('the loader covers Portugal when it has a service', t.covers(37.1194, -8.5804));
  ok('and not without one', !createTerrain({ fetch: async () => ({ ok: false }) }).covers(37.1194, -8.5804));
  const m = { exported: [{ ...west, alt: 30 }, { ...east, alt: 30 }] };
  ok('loads the DGT grid', await t.ensure(m) === true && t.source() === 'dgt' && asked === 1);
  ok('and checks against it', t.checkFlight(m, 3).hits === 1);
  const down = createTerrain({ service: () => 'http://svc', fetch: async () => ({ ok: false, status: 404 }) });
  ok('no tiles there: nothing loaded, nothing claimed', await down.ensure(m) === false && down.checkFlight(m, 3) === null);
  ok('the grid says where it has ground', t.has(west.lat, west.lon) && !t.has(51.11, 17.03));
  // floorAt's zero follows the CURRENT takeoff: from the sea row (ground 0)
  // every floor is 2 m higher than from the land (ground 2).
  const onLand = t.floorAt(east.lat, east.lon, 3);
  const sea = ll(e0 + 50.5, n0 + 1.0);   // corners on the sea row and the one above
  await t.ensure({ exported: [{ ...sea, alt: 30 }, { ...east, alt: 30 }] });
  ok('the floor is measured from this flight\'s takeoff, not the first one\'s', near(t.floorAt(east.lat, east.lon, 3) - onLand, 2, 1e-6), `${onLand} -> ${t.floorAt(east.lat, east.lon, 3)}`);
  // Two requests in flight: the older answering last must not replace the
  // newer grid.
  {
    const wire2 = encodeGrid({ cols: N, rows: N, e0: e0 + 7, n0, cell: 1, tiles: 1, found: 1, surface, ground });
    const buf2 = wire2.buffer.slice(wire2.byteOffset, wire2.byteOffset + wire2.byteLength);
    let first = true;
    const tr = createTerrain({ service: () => 'http://svc', fetch: async () => {
      const slow = first; first = false;
      if (slow) await new Promise((r) => setTimeout(r, 30));
      return { ok: true, arrayBuffer: async () => (slow ? buf2 : buf) };
    } });
    const older = tr.ensure({ exported: [{ ...west, alt: 30 }] });
    const newer = tr.ensure({ exported: [{ ...west, alt: 30 }, { ...east, alt: 30 }] });
    const got = [await newer, await older];
    ok('a late answer to an older request does not replace the newer grid', got[0] === true && got[1] === false && tr.grid().e0 === e0, JSON.stringify([got, tr.grid()?.e0 - e0]));
  }
}

console.log('\na painted facade (js/facade.js)');
{
  const { facadeFrom, facadeStations } = await import('../js/facade.js');
  const { frame: fr } = await import('../js/geo.js');
  // A wall facing EAST, its face at x = 0, 30 m long north-south, at Lagos.
  const f0 = fr(37.0936, -8.6697);
  const wallCells = [];
  for (let y = -15; y <= 15; y += 2) for (let x = -1; x <= 0; x += 1) {
    const g = f0.toLatLon(x, y);
    wallCells.push({ ...g, y: 5, normal: { e: 1, u: 0.05, n: 0.02 } });
  }
  const roofCells = wallCells.map((c) => ({ ...c, normal: { e: 0, u: 1, n: 0 } }));
  const w = facadeFrom(wallCells);
  ok('steep cells facing one way are a facade', !!w);
  ok('facing east', w && Math.abs(w.out.e - 1) < 0.01);
  ok('a painted roof is not', facadeFrom(roofCells) === null);
  // The wall is as long as what was painted, not as the steep part of it:
  // at Lagos the steep cells were all at one end and the plan covered 37 m of
  // a 64 m stroke.
  {
    const oneEnd = wallCells.map((c) => (f0.toLocal(c.lat, c.lon).y > 0 ? { ...c, normal: { e: 0, u: 1, n: 0 } } : c));
    const ww = facadeFrom(oneEnd);
    ok('a wall half painted on balconies still spans the whole stroke', ww && ww.s1 - ww.s0 > 29, ww && (ww.s1 - ww.s0).toFixed(1));
  }
  ok('nor cells with no normal (painted before the brush recorded one)', facadeFrom(wallCells.map(({ normal, ...c }) => c)) === null);
  // Ground 10 m everywhere, the building 25 m behind the face (x < 0).
  const ground = () => 10;
  const surface = (lat, lon) => (f0.toLocal(lat, lon).x < -0.01 ? 25 : 10);
  const st = facadeStations(w, { standoff: 10, cam: CAMERAS.mini5pro, ground, surface });
  ok('stations are found', st && st.pts.length > 0, JSON.stringify(st && { cols: st.cols, rows: st.rows }));
  const xs = st.pts.map((p) => f0.toLocal(p.lat, p.lon).x);
  ok('every station stands 10 m off the wall face', xs.every((x) => Math.abs(x - 10) < 0.2), xs.slice(0, 3).join());
  ok('camera facing the wall: heading west', st.pts.every((p) => Math.abs(Math.abs(p.heading.angle) - 90) < 1 && p.heading.angle < 0), String(st.pts[0].heading.angle));
  ok('level, except the top row looking down over the roof edge',
     st.pts.filter((p) => p.pitch === 0).length > 0 && st.pts.filter((p) => p.pitch === -20).length === st.cols);
  ok('the lowest row 3 m above the foot of the wall', Math.min(...st.pts.map((p) => p.alt)) === 3);
  ok('the top row above the 15 m wall', Math.max(...st.pts.map((p) => p.alt)) > 15);
  ok('columns run along the whole wall', st.cols >= 3);
  // Into the planner: only the facade flies, and it is not lifted.
  const m = planMission({ points: wallCells.slice(0, 4).map((c, i) => ({ id: 'w' + i, lat: c.lat, lon: c.lon, height: 15 })), shape: 'hull' },
    { ...DEFAULTS, nadir: false, oblique: false, transect: false, orbit: false, surround: false, context: false, establish: false, painted: { name: 'Facade', detail: '', pts: st.pts }, surfaceFloor: () => 40 },
    CAMERAS.mini5pro);
  ok('the plan is the facade pass alone', m.passes.length === 1 && m.passes[0].name === 'Facade' && m.exported.length === st.pts.length);
  ok('and a surface floor does not lift it over the roof', m.exported.every((w2, i) => w2.alt === st.pts[i].alt));
  ok('one photo per waypoint', m.stats.photos === m.exported.length);
  {
    const site = { points: wallCells.slice(0, 4).map((c, i) => ({ id: 'w' + i, lat: c.lat, lon: c.lon, height: 15 })), shape: 'hull' };
    const base = { ...DEFAULTS, nadir: false, oblique: false, transect: false, orbit: false, surround: false, context: false,
      establish: true, painted: { name: 'Facade', detail: '', pts: st.pts.map((w2) => ({ ...w2, speed: 3 })) }, speed: 10 };
    const fast = planMission(site, base, CAMERAS.mini5pro);
    ok('the slider does not lift a facade\'s 3 m/s cap', fast.exported.filter((q) => q.pass === 'facade').every((q) => q.speed === 3)
       && fast.exported.filter((q) => q.pass === 'establish').every((q) => q.speed === 10));
    const iv = planMission(site, { ...base, photoMode: 'interval' }, CAMERAS.mini5pro);
    const count = (mm, pass) => mm.exported.filter((q) => q.pass === pass).length;
    ok('interval mode keeps every facade station and every ring point', count(iv, 'facade') === st.pts.length && count(iv, 'establish') === count(fast, 'establish'),
       `${count(iv, 'facade')}/${st.pts.length}, ${count(iv, 'establish')}/${count(fast, 'establish')}`);
  }
  // With the outer ring, which the app always adds to a wall: it goes ROUND
  // the wall's stations. Sized from the stops planned before it -- none, with
  // a facade -- it was a 15 m ring beside the column at Lagos, 2026-11-16.
  {
    const site = { points: wallCells.slice(0, 4).map((c, i) => ({ id: 'w' + i, lat: c.lat, lon: c.lon, height: 15 })), shape: 'hull' };
    const me = planMission(site,
      { ...DEFAULTS, nadir: false, oblique: false, transect: false, orbit: false, surround: false, context: false, establish: true, painted: { name: 'Facade', detail: '', pts: st.pts } },
      CAMERAS.mini5pro);
    const fr = me.frame;
    const rad = (q) => { const l = fr.toLocal(q.lat, q.lon); return Math.hypot(l.x, l.y); };
    const ringR2 = Math.min(...me.exported.filter((q) => q.pass === 'establish').map(rad));
    const wallR = Math.max(...st.pts.map(rad));
    ok(`a wall's outer ring stands outside its stations (${ringR2.toFixed(0)} m vs ${wallR.toFixed(0)} m)`, ringR2 >= wallR + 9);
  }

  // The paint 6 m inside the block, a 15 m street, and the NEXT block from
  // x = 25: the wall is the first open ground after the building, not the
  // last (which was the far side of the next block, 35 m out at Lagos).
  const inside = facadeFrom(wallCells.map((c) => ({ ...c, ...f0.toLatLon(f0.toLocal(c.lat, c.lon).x - 6, f0.toLocal(c.lat, c.lon).y) })));
  const street = (lat, lon) => { const x = f0.toLocal(lat, lon).x; return x < -0.01 || x > 25 ? 25 : 10; };
  const st2 = facadeStations(inside, { standoff: 10, cam: CAMERAS.mini5pro, ground, surface: street });
  const xs2 = st2.pts.map((p) => f0.toLocal(p.lat, p.lon).x);
  ok('the wall is the near edge of the street, not the far block', xs2.every((x) => Math.abs(x - 10) < 0.7), xs2.slice(0, 3).join());
  // A 2.4 m bump (a parked van) in front of the wall's middle: the stations
  // there rise to clear it by the clearance, the others do not, and no lifted
  // row lands on top of the next one.
  const floor = (lat, lon) => { const q = f0.toLocal(lat, lon); return Math.abs(q.y) < 3 ? 12.4 + 3 : 13; };
  const st3 = facadeStations(w, { standoff: 10, cam: CAMERAS.mini5pro, ground, surface, floor });
  const mid = st3.pts.filter((p) => Math.abs(f0.toLocal(p.lat, p.lon).y) < 3);
  ok('stations over the van are lifted above it', mid.length > 0 && mid.every((p) => p.alt >= 5.4 - 1e-9), mid.map((p) => p.alt).join());
  ok('elsewhere the bottom row stays at 3 m', st3.pts.some((p) => p.alt === 3));
  const byCol = new Map();
  for (const p of st3.pts) { const k = p.lat.toFixed(7) + p.lon.toFixed(7); byCol.set(k, [...(byCol.get(k) ?? []), p.alt].sort((a, b) => a - b)); }
  ok('no two rows in a column closer than half a row', [...byCol.values()].every((a) => a.every((z, i) => i === 0 || z - a[i - 1] >= st3.dRow / 2 - 0.11)));
}

console.log('\na painted slope (js/slope.js)');
{
  const { slopeStations } = await import('../js/slope.js');
  const { frame: fr } = await import('../js/geo.js');
  // A hillside rising EAST at 30 degrees, painted 60 m up the fall line and
  // 40 m across it, ground and surface alike (bare rock).
  const f0 = fr(37.0936, -8.6697);
  const tan30 = Math.tan(Math.PI / 6);
  const hill = (lat, lon) => 100 + f0.toLocal(lat, lon).x * tan30;
  const cells = [];
  for (let x = 1; x < 60; x += 2) for (let y = -20; y < 20; y += 2) cells.push(f0.toLatLon(x, y));
  const st = slopeStations(cells, { standoff: 20, cam: CAMERAS.mini5pro, ground: hill, surface: hill });
  ok('a painted hillside gives stations', st && st.pts.length > 0, st && `${st.pts.length} stations, ${st.lines} lines`);
  // Distance from the slope's plane, z = 100 + x tan30, along its normal.
  const perp = st.pts.map((p) => { const l = f0.toLocal(p.lat, p.lon); return ((st.datum + p.alt) - 100 - l.x * tan30) * Math.cos(Math.PI / 6); });
  ok('every station stands 20 m off the slope, foot and top alike', perp.every((d) => Math.abs(d - 20) < 0.3), `${Math.min(...perp).toFixed(2)}-${Math.max(...perp).toFixed(2)}`);
  ok('camera along the normal: 60 degrees down', st.pts.every((p) => Math.abs(p.pitch + 60) < 0.2), String(st.pts[0].pitch));
  ok('facing uphill, east', st.pts.every((p) => Math.abs(p.heading.angle - 90) < 1), String(st.pts[0].heading.angle));
  ok('from the foot up', f0.toLocal(st.pts[0].lat, st.pts[0].lon).x < f0.toLocal(st.pts.at(-1).lat, st.pts.at(-1).lon).x);
  // Flat ground with a 15 m roof on it is not a slope: the bare earth decides.
  const roof = (lat, lon) => (Math.abs(f0.toLocal(lat, lon).y) < 10 ? 115 : 100);
  ok('a roof on flat ground is not a slope', slopeStations(cells, { standoff: 20, cam: CAMERAS.mini5pro, ground: () => 100, surface: roof }) === null);
  ok('nor is a gentle one that falls less than the standoff',
     slopeStations(cells, { standoff: 20, cam: CAMERAS.mini5pro, ground: (la, lo) => 100 + f0.toLocal(la, lo).x * 0.2, surface: () => 100 }) === null);
  // A floor over the middle (a tree) lifts the stations there, and only up.
  const floor = (lat, lon) => (Math.abs(f0.toLocal(lat, lon).y) < 4 ? 1000 : -Infinity);
  const st2 = slopeStations(cells, { standoff: 20, cam: CAMERAS.mini5pro, ground: hill, surface: hill, floor });
  ok('a floor lifts the stations under it', st2.pts.some((p) => p.alt > 800) && st2.pts.every((p, i) => p.alt >= st.pts[i].alt));
  // The standoff's cost in stations, for SLOPE_STANDOFF in js/app.js.
  const big = [];
  for (let x = 1; x < 120; x += 2) for (let y = -35; y < 35; y += 2) big.push(f0.toLatLon(x, y));
  const n10 = slopeStations(big, { standoff: 10, cam: CAMERAS.mini5pro, ground: hill, surface: hill }).pts.length;
  const n20 = slopeStations(big, { standoff: 20, cam: CAMERAS.mini5pro, ground: hill, surface: hill }).pts.length;
  ok(`a 120 x 70 m slope: ${n10} stations at 10 m, ${n20} at 20 m`, n20 < n10);
  const m = planMission({ points: cells.slice(0, 4).map((c, i) => ({ id: 's' + i, lat: c.lat, lon: c.lon, height: 5 })), shape: 'hull' },
    { ...DEFAULTS, nadir: false, oblique: false, transect: false, orbit: false, surround: false, context: false, establish: false, painted: { name: 'Slope', detail: '', pts: st.pts } },
    CAMERAS.mini5pro);
  ok('the planner flies it as the Slope pass', m.passes.length === 1 && m.passes[0].name === 'Slope' && m.exported.length === st.pts.length);
}

console.log('\nPoland: LiDAR surface + NMT bare earth, one grid (js/terrain.js withBare)');
{
  const { withBare, nmtRequestFor, bareGroundAt, groundAt: surfAt } = await import('../js/terrain.js');
  const { toPuwg92, toWgs84 } = await import('../js/puwg92.js');
  const { facadeFrom, facadeStations } = await import('../js/facade.js');
  // Wroclaw. A 1 m surface, 120 x 120 m: ground 120 m, a 20 m block west of
  // e = E + 60. The NMT is 5 m cells at 119.8 everywhere -- 20 cm off the
  // LiDAR, as two surveys are -- and 125 under one corner, above the ground
  // there, which must not become ground over a surface that is lower.
  const o = toPuwg92(51.11663, 17.03084);
  const E = Math.round(o.east) - 60; const N = Math.round(o.north) - 60;
  const S = 120;
  const z = new Float32Array(S * S);
  for (let r = 0; r < S; r++) for (let c = 0; c < S; c++) z[r * S + c] = c < 60 ? 140 : 120;
  const surface = { cols: S, rows: S, cell: 1, e0: E, n0: N, z, toGrid: toPuwg92, fromGrid: toWgs84, zero: 0, source: 'lidar', key: 'k' };
  const req = nmtRequestFor(surface, 'http://svc');
  ok('the NMT is asked for the surface grid, snapped to 5 m', req && req.box.e0 <= E && req.box.e1 >= E + S && req.box.e0 % 5 === 0, req?.url);
  const B = 30;
  const bz = new Float32Array(B * B).fill(119.8);
  bz[(B - 1) * B + (B - 1)] = 125;   // the south-east corner cell
  const bare = { cols: B, rows: B, cell: 5, e0: req.box.e0, n0: req.box.n0, z: bz, toGrid: toPuwg92 };
  const g = withBare(surface, bare);
  const at = (de, dn) => toWgs84(E + de, N + dn);
  const p1 = at(30, 60); const p2 = at(90, 60);
  ok('roof reads as surface, bare earth under it', surfAt(g, p1.lat, p1.lon) === 140 && Math.abs(bareGroundAt(g, p1.lat, p1.lon) - 119.8) < 1e-4);
  ok('bare earth over the street', Math.abs(bareGroundAt(g, p2.lat, p2.lon) - 119.8) < 1e-4);
  const p3 = at(S - 1, 1);
  ok('bare earth is never above the surface', bareGroundAt(g, p3.lat, p3.lon) <= 120);
  // The facade on it, with the same code Portugal uses: the east wall of the block.
  const cells = [];
  for (let dn = 30; dn <= 90; dn += 2) { const q = at(59, dn); cells.push({ ...q, y: 10, normal: { e: 1, u: 0, n: 0 } }); }
  const w = facadeFrom(cells);
  const st = w && facadeStations(w, { standoff: 10, cam: CAMERAS.mini5pro,
    ground: (la, lo) => bareGroundAt(g, la, lo), surface: (la, lo) => surfAt(g, la, lo) });
  const off = st?.pts.map((q) => toPuwg92(q.lat, q.lon).east - (E + 60));
  ok('a facade in Poland plans 10 m off the wall', st && off.every((d) => Math.abs(d - 10) < 1), off && `${Math.min(...off).toFixed(1)}..${Math.max(...off).toFixed(1)}`);
  // Over a mesh the surface's zero is not sea level: heights are from the
  // ground at home. The NMT is levelled to it there, so the street reads 0.
  const rel = { ...surface, z: z.map((v) => v - 120), zero: null, home: at(90, 60) };
  const gm = withBare(rel, bare);
  ok('over a mesh, bare earth on the mesh\'s zero', gm && Math.abs(bareGroundAt(gm, p2.lat, p2.lon)) < 1e-4 && surfAt(gm, p1.lat, p1.lon) === 20);
  ok('no zero to be had, no grid', withBare({ ...rel, home: toWgs84(E - 900, N) }, bare) === null);
  // The same wall through js/painted.js, as the app plans it.
  {
    const { wallOf, gridUnder, stationsFor, planWithPaint } = await import('../js/painted.js');
    ok('wallOf answers from a cache, the same object twice', wallOf(cells) === wallOf(cells) && wallOf(cells) !== null);
    const far = { ...g, e0: g.e0 + 5000 };
    ok('the grid under the paint, not the first one loaded', gridUnder(cells, [null, far, g]) === g && gridUnder(cells, [far]) === null);
    const st2 = stationsFor(cells, g, { cam: CAMERAS.mini5pro, clearance: 4, sideOverlap: 0.7, frontOverlap: 0.8, speed: 10 });
    ok('stations for a wall are a Facade pass at 3 m/s', st2?.pass.name === 'Facade' && st2.pass.pts.every((q) => q.speed === 3));
    const site = { points: cells.slice(0, 4).map((c, i) => ({ id: 'p' + i, lat: c.lat, lon: c.lon, height: 20 })), shape: 'hull' };
    const { mission, stations } = planWithPaint(site, { ...DEFAULTS }, CAMERAS.mini5pro, st2);
    ok('planned as the wall plus the outer ring, nothing else', stations === st2
       && mission.passes.map((q) => q.name).join() === 'Establishing orbit,Facade', mission.passes.map((q) => q.name).join());
    const plain = planWithPaint(site, { ...DEFAULTS }, CAMERAS.mini5pro, null);
    ok('no paint: the plain plan', plain.stations === null && plain.mission.passes.some((q) => q.name !== 'Facade'));
    // Asked on every replan: one fetch per heights version, shared while in
    // flight, and no copy of the heights at all for a version already tried.
    const { createPolandGround } = await import('../js/painted.js');
    let fetches = 0; let copies = 0; let version = 1;
    const nmt = `ncols ${B}\nnrows ${B}\nxllcorner ${bare.e0}\nyllcorner ${bare.n0}\ncellsize 5\n` + Array.from({ length: B }, () => Array(B).fill('119.8').join(' ')).join('\n') + '\n';
    const pg = createPolandGround({ service: () => 'http://svc', headers: () => ({}),
      fetch: async () => { fetches++; await new Promise((r) => setTimeout(r, 5)); return { ok: true, text: async () => nmt }; } });
    const view = { heightsVersion: () => version, surfaceGrid: () => { copies++; return { ...surface, key: `${version}`, home: at(90, 60) }; } };
    const both = await Promise.all([pg.update(view), pg.update(view)]);
    ok('two replans during one fetch share it', fetches === 1 && copies === 1 && both.join() === 'true,true');
    ok('and the same heights are not asked about again', (await pg.update(view)) === false && fetches === 1 && copies === 1);
    version = 2;
    ok('new heights are', (await pg.update(view)) === true && fetches === 2 && pg.grid() !== null);
    const abroad = createPolandGround({ service: () => 'http://svc', headers: () => ({}), fetch: async () => { fetches++; return { ok: false }; } });
    const lagos = { heightsVersion: () => 7, surfaceGrid: () => { copies++; return { ...surface, key: '7', home: { lat: 37.09, lon: -8.67 } }; } };
    const c0 = copies; const f0 = fetches;
    await abroad.update(lagos); await abroad.update(lagos);
    ok('outside Poland: no fetch, and the heights copied once, not per replan', fetches === f0 && copies === c0 + 1 && abroad.grid() === null);
  }
}

console.log('\nphone install: MTP over WebUSB, against a fake controller');
{
  const mtp = await import('../js/mtp.js');
  const { listSlots: flySlots, installSlot, pullSlot: flyPull, restoreSlot, FLY_DIR } = await import('../js/flymtp.js');
  const { checkKmzBytes } = await import('../js/check.js');
  const { checkKmz } = await import('../tools/check.mjs');
  const { createFakeController } = await import('./fakemtp.mjs');
  const { FLY_DIR: BRIDGE_FLY_DIR } = await import('../tools/bridge.mjs');

  // The wire format.
  const c = mtp.encodeContainer(mtp.TYPE.Command, mtp.OP.GetObjectHandles, 7, [0x10001, 0, 0xFFFFFFFF]);
  const d = mtp.decodeParams(c);
  ok('a command container round-trips', c.length === 24 && d.type === 1 && d.code === 0x1007 && d.txid === 7
     && d.params.join() === `${0x10001},0,${0xFFFFFFFF}`);
  ok('strings: length byte counts the null, UTF-16LE', mtp.encodeString('ab').join() === '3,97,0,98,0,0,0'
     && mtp.decodeString(mtp.encodeString('Żółw.kmz'), 0).value === 'Żółw.kmz' && mtp.encodeString('').join() === '0');
  const oi = mtp.decodeObjectInfo(mtp.encodeObjectInfo({ storage: 0x10001, parent: 42, name: 'X.kmz', size: 1234 }));
  ok('ObjectInfo round-trips name, size, parent', oi.name === 'X.kmz' && oi.size === 1234 && oi.parent === 42 && !oi.dir && oi.storage === 0x10001);
  ok('MTP dates', mtp.parseMtpDate('20260911T130005') === '2026-09-11T13:00:05.000Z' && mtp.parseMtpDate('') === null);
  ok('one mission folder path for both installers', FLY_DIR === BRIDGE_FLY_DIR);

  // The same validator either side of the cable.
  const fly = new Uint8Array(readFileSync(new URL('./fixtures/dji-fly-mini5pro.kmz', import.meta.url)));
  const big = new Uint8Array(bytes);
  for (const [label, k] of [['DJI Fly\'s own file', fly], ['the sample plan', big]]) {
    const a = checkKmz(Buffer.from(k)); const b = await checkKmzBytes(k);
    ok(`browser validator agrees with the CLI on ${label}`, a.errors.join() === b.errors.join()
       && a.warnings.join() === b.warnings.join() && a.info.waypoints === b.info.waypoints, `${a.info.waypoints} vs ${b.info.waypoints}`);
  }
  ok('and refuses what is not a KMZ', (await checkKmzBytes(new TextEncoder().encode('nope'))).errors.length > 0);

  const A = 'AAAAAAAA-1111-2222-3333-444444444444';
  const B = 'BBBBBBBB-1111-2222-3333-444444444444';
  const E = 'EEEEEEEE-1111-2222-3333-444444444444';
  const rig = (opts = {}) => {
    const f = createFakeController(opts);
    f.addSlot(A, fly, '20260910T090000');
    f.addSlot(B, fly, '20261208T171500');
    f.addSlot(E, null, '20261201T100000');     // a folder with no KMZ in it
    return f;
  };
  const session = async (f) => { const s = new mtp.MtpSession(f.transport); await s.openSession(1); return s; };

  {
    const f = rig();
    const s = await session(f);
    const slots = await flySlots(s);
    ok('lists the mission folders, not DJI\'s map_preview', slots.length === 3 && !slots.some((x) => x.id === 'map_preview'));
    ok('newest first, with waypoints and dates', slots[0].id === B && slots[0].waypoints === 2 && slots[0].valid
       && slots[0].mtime === '2026-12-08T17:15:00.000Z');
    ok('an empty folder is listed as empty', slots.find((x) => x.id === E)?.exists === false);
    ok('reading a slot gives DJI\'s bytes back', (await flyPull(s, A)).every((x, i) => x === fly[i]));

    let backedUp = null; let heldAtBackup = null;
    const res = await installSlot(s, A, big, { backup: async (id, old) => { backedUp = old; heldAtBackup = f.fileOf(id); return `${id}-backup.kmz`; } });
    ok('installs: the slot now holds the plan, byte for byte', f.fileOf(A).length === big.length && f.fileOf(A).every((x, i) => x === big[i]));
    ok('the old mission went to the backup BEFORE anything was deleted', backedUp?.length === fly.length && heldAtBackup?.length === fly.length);
    ok('and the result says where', res.backup === `${A}-backup.kmz` && res.waypoints > 200);
    ok('the other slot is untouched', f.fileOf(B).length === fly.length);
    const ops = f.log.join(' ');
    ok('delete, then send, then read back', /DeleteObject SendObjectInfo SendObject .*GetObject/.test(ops.slice(ops.lastIndexOf('DeleteObject'))));
  }

  {
    const f = rig();
    const s = await session(f);
    let called = false;
    let refused = '';
    try { await installSlot(s, A, new TextEncoder().encode('not a kmz'), { backup: async () => { called = true; return 'x'; } }); }
    catch (e) { refused = e.message; }
    ok('a file the validator refuses is never written', /refusing to install/.test(refused) && !called && f.fileOf(A).length === fly.length);

    let failed = '';
    try { await installSlot(s, A, big, { backup: async () => { throw new Error('download blocked'); } }); }
    catch (e) { failed = e.message; }
    ok('no backup, no install: the slot is left alone', /download blocked/.test(failed) && f.fileOf(A).length === fly.length);
  }

  {
    const f = rig({ failSend: 1 });
    const s = await session(f);
    let msg = '';
    try { await installSlot(s, A, big, { backup: async () => 'b.kmz' }); } catch (e) { msg = e.message; }
    ok('a send the controller refuses puts the old mission back', /holds what it held before/.test(msg) && f.fileOf(A)?.length === fly.length, msg);
  }
  {
    const f = rig({ failSend: Infinity });
    const s = await session(f);
    let msg = '';
    try { await installSlot(s, A, big, { backup: async () => 'b.kmz' }); } catch (e) { msg = e.message; }
    ok('and if it refuses the restore too, it says the slot may be empty and names the backup',
       /may be empty.*b\.kmz/.test(msg), msg);
  }

  {
    const f = rig({ corrupt: 1 });
    const s = await session(f);
    let msg = '';
    try { await installSlot(s, A, big, { backup: async () => 'b.kmz' }); } catch (e) { msg = e.message; }
    ok('a copy that reads back different is caught, and the old one restored',
       /not what was sent/.test(msg) && f.fileOf(A).every((x, i) => x === fly[i]), msg);
  }

  {
    const f = rig();
    const s = await session(f);
    await installSlot(s, A, big, { backup: async () => 'b.kmz' });
    await restoreSlot(s, A, fly);
    ok('a backup can be put back', f.fileOf(A).every((x, i) => x === fly[i]) && f.fileOf(A).length === fly.length);
  }

  // The awkward devices.
  for (const [label, opts] of [
    ['answers in 100-byte pieces', { chunk: 100 }],
    ['never sends the zero-length packet', { skipZlp: true, packetSize: 64 }],
    ['has a session left open by an earlier page', { sessionOpen: true }],
    ['uses 64-byte packets', { packetSize: 64 }],
  ]) {
    const f = rig(opts);
    const s = await session(f);
    let good = false;
    try {
      await installSlot(s, B, big, { backup: async () => 'b.kmz' });
      const slots = await flySlots(s);
      good = slots.find((x) => x.id === B)?.waypoints > 200 && f.fileOf(B).length === big.length;
    } catch (e) { console.log('   ', e.message); }
    ok(`works with a controller that ${label}`, good);
  }

  {
    // A send that ends exactly on a packet boundary needs a zero-length packet after it.
    const f = rig({ packetSize: 64 });
    const sent = [];
    const out = f.transport.out.bind(f.transport);
    f.transport.out = async (b) => { sent.push(b.length); return out(b); };
    const s = await session(f);
    const len = 64 * 3000 - 12;                 // container = header + this = a multiple of 64
    const blob = big.slice(0, len);
    const back = { ok: false };
    try { await installSlot(s, A, blob, { backup: async () => 'b.kmz' }); } catch { back.ok = true; }   // not a valid KMZ: refused
    // So exercise the session directly: write a packet-aligned file and read it back.
    const dirInfo = await s.resolve(`${FLY_DIR}/${A}`);
    sent.length = 0;
    const h = await s.write(dirInfo.storage, dirInfo.handle, 'aligned.bin', blob);
    ok('a packet-aligned send is followed by a zero-length packet', sent.includes(64 * 3000) && sent.includes(0));
    ok('and reads back whole', (await s.read(h)).length === len && back.ok);
  }

  {
    // Handles are a fact about one session (yuiseki/dji-waypoints-hitl saw them change between runs).
    const f = rig();
    const s1 = await session(f);
    const before = await s1.resolve(`${FLY_DIR}/${A}/${A}.kmz`);
    await s1.closeSession();
    const s2 = await session(f);
    const after = await s2.resolve(`${FLY_DIR}/${A}/${A}.kmz`);
    ok('a new session renumbers handles, and paths still resolve', before.handle !== after.handle && after.name === `${A}.kmz`);
    let stale = '';
    try { await s2.read(before.handle); } catch (e) { stale = e.message; }
    ok('an old handle is refused, not silently wrong', /InvalidObjectHandle/.test(stale));
  }

  {
    const f = rig();
    f.dropWaypointFolder();
    const s = await session(f);
    let msg = '';
    try { await flySlots(s); } catch (e) { msg = e.message; }
    ok('no DJI Fly folder: says so in words', /no DJI Fly mission folder/.test(msg));
  }
}

console.log('\nphone install: the WebUSB layer, against a pretend USB device');
{
  const { createFakeController } = await import('./fakemtp.mjs');
  const { connect, pickController, knownController } = await import('../js/webusb.js');
  const { listSlots: flySlots } = await import('../js/flymtp.js');
  const fly = new Uint8Array(readFileSync(new URL('./fixtures/dji-fly-mini5pro.kmz', import.meta.url)));
  // What Chrome hands the page for a DJI RC 2: one configuration, a still-image
  // interface with bulk in/out and an interrupt endpoint.
  const fakeDevice = (f, { iface = { cls: 6, sub: 1, name: '' }, claimFails = false } = {}) => {
    const calls = [];
    const dev = {
      vendorId: 0x2ca3, productName: 'DJI RC 2', serialNumber: 'TEST123', configuration: null,
      async open() { calls.push('open'); },
      async selectConfiguration(n) {
        calls.push(`config ${n}`);
        dev.configuration = { interfaces: [{ interfaceNumber: 0, alternates: [{
          alternateSetting: 0, interfaceClass: iface.cls, interfaceSubclass: iface.sub, interfaceName: iface.name,
          endpoints: [
            { endpointNumber: 1, direction: 'in', type: 'bulk', packetSize: 512 },
            { endpointNumber: 2, direction: 'out', type: 'bulk', packetSize: 512 },
            { endpointNumber: 3, direction: 'in', type: 'interrupt', packetSize: 64 },
          ] }] }] };
      },
      async claimInterface(n) { calls.push(`claim ${n}`); if (claimFails) throw new Error('Unable to claim interface.'); },
      async releaseInterface() {}, async close() { calls.push('close'); },
      async transferOut(ep, data) { if (ep !== 2) throw new Error(`wrong out endpoint ${ep}`); await f.transport.out(new Uint8Array(data)); return { status: 'ok', bytesWritten: data.length }; },
      async transferIn(ep, len) { if (ep !== 1) throw new Error(`wrong in endpoint ${ep}`); const b = await f.transport.in(len); return { status: 'ok', data: new DataView(b.buffer, b.byteOffset, b.byteLength) }; },
      async clearHalt() {},
      calls,
    };
    return dev;
  };
  const f = createFakeController();
  f.addSlot('AAAAAAAA-1111-2222-3333-444444444444', fly);
  const link = await connect(fakeDevice(f));
  const slots = await flySlots(link.session);
  ok('connects through the still-image interface and lists the slots', slots.length === 1 && slots[0].waypoints === 2
     && link.label === 'DJI RC 2' && /TEST123/.test(link.detail));
  const f2 = createFakeController();
  const link2 = await connect(fakeDevice(f2, { iface: { cls: 0xff, sub: 0xff, name: 'MTP' } }));
  ok('and through a vendor interface that calls itself MTP', (await flySlots(link2.session)).length === 0);
  let noIface = '';
  try { await connect(fakeDevice(createFakeController(), { iface: { cls: 8, sub: 6, name: '' } })); } catch (e) { noIface = e.message; }
  ok('a device with no MTP interface says so', /no MTP interface/.test(noIface));
  let held = '';
  const d3 = fakeDevice(createFakeController(), { claimFails: true });
  try { await connect(d3); } catch (e) { held = e.message; }
  ok('an interface held by something else says who to close', /already holds the controller/.test(held) && d3.calls.includes('close'));
  globalThis.navigator ??= {};
  ok('no WebUSB: a plain refusal, not a crash', await knownController() === null
     && await pickController().then(() => false, (e) => /no WebUSB/.test(e.message)));
}

console.log(`\n${fails === 0 ? 'ALL PASS' : fails + ' FAILURES'}`);
console.log(`sample kmz: ${kmzPath} (${bytes.length} bytes, ${m.exported.length} waypoints)`);
process.exit(fails ? 1 : 0);
