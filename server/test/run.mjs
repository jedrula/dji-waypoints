// Tests for the heights service. Nothing here touches the network or GUGiK:
// the index is a recorded response and the point cloud is a synthetic tile,
// so this runs in a second, offline, on any machine.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toPuwg92, toWgs84, inPoland } from '../../js/puwg92.js';
import { findTiles } from '../src/gugik.js';
import { readHeader, forEachPoint } from '../src/laz.js';
import { pl2000ToWgs84 } from '../../js/puwg92.js';
import { createTile, tileOf, originOf, TILE_M, SIZE, NO_DATA, MAX_H } from '../src/ndsm.js';
import { createStore, LISTS } from '../src/store.js';
import { createScene, GRID, CELL_M, KIND } from '../src/scene.js';
import { createOrthoStore, ORTHO_PX } from '../src/ortho.js';
import { createBdotStore, findPackage, LINE_KIND } from '../src/bdot.js';
import { parseBuildings, measuredTop, findPackage as findBuildings } from '../src/buildings.js';
import { withNodata } from '../src/dtm.js';
import { parseAsciiGrid } from '../../js/terrain.js';

let fails = 0;
const ok = (name, cond, extra = '') => {
  if (cond) console.log(`  ok   ${name}`);
  else { console.log(`  FAIL ${name} ${extra}`); fails++; }
};
const near = (a, b, tol) => Math.abs(a - b) <= tol;

console.log('\nprojection');
{
  // Cybulskiego 22, Wroclaw -- the address the whole exercise started from.
  const { east, north } = toPuwg92(51.1166299, 17.0308393);
  ok('PUWG92 easting', near(east, 362219, 2), east.toFixed(1));
  ok('PUWG92 northing', near(north, 362939, 2), north.toFixed(1));
  // The trap this project keeps falling into: at Wroclaw the two are 720 m
  // apart, so a swap stays plausible. Assert they are not interchangeable.
  ok('easting and northing are distinguishable here', Math.abs(east - north) > 500);
  const back = toWgs84(east, north);
  ok('round trips to within a centimetre',
     near(back.lat, 51.1166299, 1e-6) && near(back.lon, 17.0308393, 1e-6));
  // A place where a swap would be obvious, as a control.
  const gd = toPuwg92(54.3520, 18.6466);
  ok('Gdansk is north of Wroclaw', gd.north > north + 200000);
  ok('inPoland accepts Wroclaw', inPoland(51.11, 17.03));
  ok('inPoland rejects Berlin', !inPoland(52.52, 13.40));
}

console.log('\ntile addressing');
{
  const { te, tn } = tileOf(362219, 362939);
  ok('tile index floors to the grid', te === 724 && tn === 725, `${te},${tn}`);
  const { e0, n0 } = originOf(te, tn);
  ok('origin is the south-west corner', e0 === 362000 && n0 === 362500, `${e0},${n0}`);
  ok('the point falls inside its own tile',
     362219 >= e0 && 362219 < e0 + TILE_M && 362939 >= n0 && 362939 < n0 + TILE_M);
  // Negative coordinates never occur in Poland, but flooring must not round
  // toward zero if they ever did -- that would put two tiles at index 0.
  ok('floors rather than truncates', tileOf(-1, -1).te === -1);
}

console.log('\nheight grid');
{
  // A synthetic tile: flat ground at 100 m, one 30 m block, one cell of noise
  // that must be ignored, and a quadrant with no returns at all.
  const { e0, n0 } = originOf(724, 725);
  const pts = [];
  for (let dy = 0; dy < 400; dy += 1) {
    for (let dx = 0; dx < 400; dx += 1) pts.push([e0 + dx, n0 + dy, 100, 2]);
  }
  for (let dy = 100; dy < 140; dy += 1) {
    for (let dx = 100; dx < 140; dx += 1) pts.push([e0 + dx, n0 + dy, 130.4, 6]);
  }
  pts.push([e0 + 200, n0 + 200, 9000, 7]);          // noise, class 7
  pts.push([e0 + 480, n0 + 480, 100, 2]);           // lone point in the far corner

  const t = createTile(724, 725);
  for (const [e, n, z, c] of pts) t.addPoint(e, n, z, c);
  const built = t.finish();
  ok('produces a tile', Boolean(built));
  const { data, stats } = built;
  ok('one byte per square metre', data.length === SIZE * SIZE);

  const cell = (dx, dy) => data[Math.floor(TILE_M - dy) * SIZE + Math.floor(dx)];
  ok('flat ground reads as zero', cell(50, 50) === 0, String(cell(50, 50)));
  // 130.4 - 100 = 30.4, and heights round UP because this decides clearance.
  ok('a 30.4 m block reads as 31, not 30', cell(120, 120) === 31, String(cell(120, 120)));
  ok('noise is discarded', stats.maxHeight <= MAX_H && stats.maxHeight === 31, String(stats.maxHeight));
  ok('unsurveyed ground is no-data, not zero', cell(450, 300) === NO_DATA, String(cell(450, 300)));
  // 400x400 surveyed out of 500x500.
  ok('coverage reports the gap', near(stats.coverage, 0.64, 0.01), String(stats.coverage));
  ok('class counts exclude noise', !stats.classes[7]);
  ok('ground and building classes counted', stats.classes[2] > 0 && stats.classes[6] > 0);
}

console.log('\nheight grid, safety properties');
{
  const t = createTile(0, 0);
  // Sloping ground, so a naive global-minimum floor would inflate every
  // height at the high end of the slope.
  for (let dy = 0; dy < 500; dy += 2) {
    for (let dx = 0; dx < 500; dx += 2) t.addPoint(dx, dy, 100 + dx * 0.05, 2);
  }
  // A 10 m mast at the top of the slope.
  t.addPoint(400, 250, 100 + 400 * 0.05 + 10, 5);
  const { data } = t.finish();
  const at = (dx, dy) => data[Math.floor(500 - dy) * SIZE + Math.floor(dx)];
  ok('a slope does not become height', at(400, 100) <= 1, String(at(400, 100)));
  // The ground model takes the LOWEST ground return in each 10 m cell, which
  // on a slope is its downhill edge -- so ground reads slightly low and every
  // height above it reads slightly high. That bias is deliberate: at a 5%
  // slope it is a quarter of a metre, and it is a quarter of a metre of extra
  // clearance rather than a quarter of a metre less. Assert the size of it,
  // and assert the direction, which is the part that matters.
  const measured = at(400, 250);
  ok('an object on a slope measures against local ground',
     measured >= 10 && measured <= 11, String(measured));
  ok('and the slope bias never under-reports', measured >= 10, String(measured));

  // Everything above the cap must clamp, never wrap around to a small number.
  const tall = createTile(0, 0);
  tall.addPoint(10, 10, 0, 2);
  tall.addPoint(10, 10, 5000, 6);
  ok('absurd heights clamp instead of wrapping',
     tall.finish().data[Math.floor(500 - 10) * SIZE + 10] === MAX_H);
}

console.log('\nGUGiK index');
{
  // Recorded index entries over a 500 m box. In 2024 a PUWG92 sheet covers
  // the west half and a PL-2000 one (laz.js reprojects it) the east; a
  // system nothing reprojects is skipped, since read as PUWG92 its points
  // land in the Baltic; one sheet flown twice keeps its later flight; and a
  // denser sheet over the same ground wins.
  const member = (n0, e0, n1, e1, crs, url, { godlo = url, flown = '', density = '12 p/m2' } = {}) => `<wfs:member>
    <gml:lowerCorner>${n0} ${e0}</gml:lowerCorner>
    <gml:upperCorner>${n1} ${e1}</gml:upperCorner>
    <gugik:godlo>${godlo}</gugik:godlo>
    <gugik:akt_data gml:id="x"><gml:timePosition>${flown}</gml:timePosition></gugik:akt_data>
    <gugik:uklad_xy>${crs}</gugik:uklad_xy>
    <gugik:char_przestrz>${density}</gugik:char_przestrz>
    <gugik:url_do_pobrania>${url}</gugik:url_do_pobrania>
  </wfs:member>`;

  const index = {
    2024: [
      member(362500, 362000, 363000, 362250, 'PL-1992', 'https://x/a.laz'),
      member(362500, 362250, 363000, 362500, 'UTM 33N', 'https://x/utm.laz'),
      member(362500, 362250, 363000, 362500, 'PL-2000:S6', 'https://x/march.laz', { godlo: 'S1', flown: '2024-03-20' }),
      member(362500, 362250, 363000, 362500, 'PL-2000:S6', 'https://x/august.laz', { godlo: 'S1', flown: '2024-08-12' }),
      member(362500, 362250, 363000, 362500, 'PL-2000:S6', 'https://x/may.laz', { godlo: 'S1', flown: '2024-05-01' }),
      member(362500, 362250, 362750, 362500, 'PL-1992', 'https://x/sparse.laz', { godlo: 'S2', flown: '2024-08-12', density: '4 p/m2' }),
      member(900000, 900000, 900500, 900500, 'PL-1992', 'https://x/far.laz'),
    ],
  };
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    const year = url.match(/LIDAR(\d{4})/)[1];
    return { ok: true, text: async () => `<wfs:FeatureCollection>${(index[year] ?? []).join('')}</wfs:FeatureCollection>` };
  };
  const box = { e0: 362000, n0: 362500, e1: 362500, n1: 363000 };
  const found = await findTiles(box, { fetchImpl });
  const urls = found.map((f) => f.url.split('/').pop()).sort();
  ok('covers the box with PUWG92 and PL-2000 sheets', urls.join() === 'a.laz,august.laz', urls.join());
  ok('skips a system it cannot reproject', !urls.includes('utm.laz'));
  ok('a sheet flown twice keeps the later flight', !urls.includes('march.laz') && !urls.includes('may.laz'));
  ok('the denser sheet wins over the same ground', !urls.includes('sparse.laz'));
  ok('skips tiles that do not overlap', !found.some((f) => f.url.endsWith('far.laz')));
  ok('reports the year and density', found[0]?.year === 2024 && found[0]?.density === '12 p/m2');
  ok('tries newest years first', calls[0].includes('LIDAR2026'));
  ok('stops once the box is covered', !calls.some((u) => u.includes('LIDAR2023')));

  // A box on the edge of a newer survey: 2025 covers only the west half, and
  // the east half comes from 2023 rather than coming back empty.
  index[2025] = [member(362500, 362000, 363000, 362250, 'PL-1992', 'https://x/new-west.laz')];
  index[2023] = [member(362500, 362000, 363000, 362500, 'PL-1992', 'https://x/old-all.laz')];
  delete index[2024];
  const edge = (await findTiles(box, { fetchImpl })).map((f) => `${f.year}:${f.url.split('/').pop()}`);
  ok('an older survey fills what the newer leaves', edge.join() === '2025:new-west.laz,2023:old-all.laz', edge.join());

  // Mnich: the only sheet is a 2012 flight, indexed under the Kronstadt 86
  // datum. Found there -- and only once the EVRF2007 index has had its turn.
  const kron = [];
  const kronFetch = async (url) => {
    kron.push(url);
    const hit = url.includes('LidarKRON86') && url.includes('LIDAR2012');
    return { ok: true, text: async () => `<wfs:FeatureCollection>${hit ? member(362500, 362000, 363000, 362500, 'PL-1992', 'https://x/tatry-2012.laz') : ''}</wfs:FeatureCollection>` };
  };
  const tatry = (await findTiles(box, { fetchImpl: kronFetch })).map((f) => `${f.year}:${f.url.split('/').pop()}`);
  ok('ground only the older Kronstadt index covers is found there', tatry.join() === '2012:tatry-2012.laz', tatry.join());
  ok('after every EVRF2007 year has been asked',
     kron.findIndex((u) => u.includes('LidarKRON86')) > kron.findLastIndex((u) => u.includes('LidarEVRF2007')));

  // The axis-order trap, asserted so it cannot silently regress: BBOX must be
  // north,east, and must carry the URN that pins the order.
  const bbox = decodeURIComponent(calls[0].match(/BBOX=([^&]+)/)[1]);
  ok('BBOX is north,east with an explicit URN',
     bbox.startsWith(`${box.n0},${box.e0},${box.n1},${box.e1}`) && bbox.includes('urn:ogc:def:crs:EPSG::2180'),
     bbox);
}

console.log('\nPL-2000 sheets');
{
  // A bare LAS header -- just the fields readHeader looks at -- with the
  // bounds of Wroclaw's 2025 sheet in PL-2000 zone 6.
  const header = (e0, n0, e1, n1) => {
    const b = new Uint8Array(375);
    const dv = new DataView(b.buffer);
    b.set([76, 65, 83, 70]);
    b[25] = 2;
    b[104] = 3;
    dv.setUint16(105, 34, true);
    for (const [at, v] of [[131, 0.01], [139, 0.01], [147, 0.01], [179, e1], [187, e0], [195, n1], [203, n0]]) dv.setFloat64(at, v, true);
    return b;
  };
  const h = readHeader(header(6432000, 5665000, 6432560, 5665830));
  const exact = (x, y) => { const g = pl2000ToWgs84(x, y); const p = toPuwg92(g.lat, g.lon); return [p.east, p.north]; };
  let worst = 0;
  for (let i = 0; i <= 10; i++) {
    for (let j = 0; j <= 10; j++) {
      const x = 6432000 + 56 * i, y = 5665000 + 83 * j;
      const a = h.toPuwg(x, y), t = exact(x, y);
      worst = Math.max(worst, Math.hypot(a[0] - t[0], a[1] - t[1]));
    }
  }
  ok('points move into PUWG92 within a centimetre of the exact chain', worst < 0.01, `${worst.toFixed(4)} m`);
  ok('and the bounds with them', h.bounds.e0 > 300000 && h.bounds.e0 < 400000 && h.bounds.n0 > 300000 && h.bounds.n0 < 400000,
     JSON.stringify(h.bounds));
  ok('a PUWG92 sheet is left exactly as read', !readHeader(header(362000, 362000, 362500, 362500)).toPuwg);

  // Uncompressed LAS, as the 2019-2021 sheets are: two format-3 records after
  // the header, read without laz-perf and reprojected on the way out.
  const las = new Uint8Array(375 + 2 * 34);
  las.set(header(6432000, 5665000, 6432560, 5665830));
  const lv = new DataView(las.buffer);
  lv.setUint32(96, 375, true);
  lv.setUint32(107, 2, true);
  const rec = (i, x, y, z, k, r) => {
    const o = 375 + i * 34;
    lv.setInt32(o, Math.round(x * 100), true); lv.setInt32(o + 4, Math.round(y * 100), true); lv.setInt32(o + 8, Math.round(z * 100), true);
    las[o + 15] = k;
    lv.setUint16(o + 28, r, true);
  };
  rec(0, 6432100, 5665100, 120.5, 5, 40000);
  rec(1, 6432400, 5665700, 118.25, 2, 1000);
  const got = [];
  await forEachPoint(las, (e, n, z, k, r) => got.push({ e, n, z, k, r }), { rgb: true });
  const want = exact(6432100, 5665100);
  ok('plain LAS is read without laz-perf', got.length === 2 && got[0].k === 5 && got[1].z === 118.25 && got[0].r === 40000,
     JSON.stringify(got));
  ok('and lands in PUWG92', Math.hypot(got[0].e - want[0], got[0].n - want[1]) < 0.01);
}

console.log('\nsync store');
{
  const dir = mkdtempSync(join(tmpdir(), 'heights-'));
  const store = createStore({ dir });
  const key = 'andrzej-H5rGhCrCRmPXoRSFUA8etg';
  const plans = LISTS['/sync'];

  // Real times, because a tombstone is only kept for a window now and one dated
  // 1970 is one the store is entitled to have already forgotten.
  const T = Date.now();
  const a = await store.put(plans, key, [{ id: 'aaaaaa', updatedAt: T - 40, name: 'one', code: 'v2.x' }]);
  ok('stores a plan', a.length === 1 && a[0].name === 'one');
  const b = await store.put(plans, key, [{ id: 'aaaaaa', updatedAt: T - 30, name: 'two', code: 'v2.y' }]);
  ok('last write wins per id', b.length === 1 && b[0].name === 'two');
  const c = await store.put(plans, key, [{ id: 'aaaaaa', updatedAt: T - 35, name: 'stale', code: 'v2.z' }]);
  ok('an older write does not win', c[0].name === 'two');
  const d = await store.put(plans, key, [{ id: 'aaaaaa', deleted: true, updatedAt: T - 20 }]);
  ok('a tombstone travels like any other write', d[0].deleted === true);
  ok('rejects a record with no usable id',
     (await store.put(plans, key, [{ id: '!!', updatedAt: T - 10, name: 'x', code: 'y' }])).length === 1);
  ok('separate keys are separate lists',
     (await store.get(plans, 'someone-else-0123456789abcdef')).length === 0);

  // Two syncs landing together. On a filesystem this is the case that loses
  // data if the writes are not serialised -- both read the same file, both
  // merge against the same stale copy, and the later write wins outright.
  const store2 = createStore({ dir });
  const key2 = 'concurrent-0123456789abcdefgh';
  await Promise.all([
    store2.put(plans, key2, [{ id: 'p1aaaa', updatedAt: T - 3, name: 'first', code: 'a' }]),
    store2.put(plans, key2, [{ id: 'p2aaaa', updatedAt: T - 2, name: 'second', code: 'b' }]),
    store2.put(plans, key2, [{ id: 'p3aaaa', updatedAt: T - 1, name: 'third', code: 'c' }]),
  ]);
  const all = await store2.get(plans, key2);
  ok('concurrent syncs do not lose records', all.length === 3, `kept ${all.length} of 3`);

  const obstacles = LISTS['/obstacles'];
  const good = await store.put(obstacles, key, [{
    id: 'obsaaa', updatedAt: T - 5, name: '~building',
    north: 51.12, south: 51.11, east: 17.04, west: 17.03, height: 24,
  }]);
  ok('stores an obstacle', good.length === 1 && good[0].height === 24);
  const huge = await store.put(obstacles, key, [{
    id: 'obsbbb', updatedAt: T - 4, north: 52, south: 51, east: 18, west: 17, height: 24,
  }]);
  ok('rejects a box the size of a country', huge.length === 1);

  rmSync(dir, { recursive: true, force: true });
}

console.log('\nsync over HTTP');
{
  // The store tests above say nothing about routing, about which list a request
  // lands in, or about one list being able to clobber the other -- which is the
  // part that would cost real data. These ran against the Cloudflare Worker
  // until it was deleted; this service is the only implementation now, so they
  // run against it, over a real socket.
  const dir = mkdtempSync(join(tmpdir(), 'heights-http-'));
  process.env.DATA_DIR = dir;
  const { server } = await import('../src/server.js');
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const KEY = 'andrzej-H5rGhCrCRmPXoRSFUA8etg';
  const post = (path, body, headers = { 'X-Sync-Key': KEY }) => fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

  const T = Date.now();
  const plan = { id: 'planaa', name: 'Yard', code: 'v1.aaa', updatedAt: T - 4000 };
  const box = { id: 'boxaaa', name: 'Shed', height: 4, updatedAt: T - 4000,
                north: 50.001, south: 50, east: 19.001, west: 19 };

  let res = await post('/sync', { plans: [plan] });
  let body = await res.json();
  ok('the plan route stores a plan', res.status === 200 && body.plans[0].code === 'v1.aaa');

  res = await post('/obstacles', { obstacles: [box] });
  body = await res.json();
  ok('the obstacle route stores an obstacle', res.status === 200 && body.obstacles[0].height === 4);

  // The two lists must never share storage: an obstacle sync that wiped the
  // plan library would be the worst bug in here.
  body = await (await post('/sync', { plans: [] })).json();
  ok('storing obstacles leaves the plans alone',
     body.plans.length === 1 && body.plans[0].id === 'planaa');

  ok('an unknown route is a 404, not a silent success',
     (await post('/nope', { plans: [] })).status === 404);
  ok('a request with no sync key is refused',
     (await post('/obstacles', { obstacles: [] }, {})).status === 401);

  // The gate is above the route table, not inside the list routes. It used to
  // be inside them, which left every /v1/* route open -- and a /v1/tile miss
  // downloads ~223 MB of LiDAR from GUGiK, so that was an open pipe pointed at
  // a public agency rather than merely an unauthenticated read.
  ok('a data route with no key is refused too, not just the lists',
     (await fetch(base + '/v1/health')).status === 401);
  ok('and the same route answers once the key is there',
     (await fetch(base + '/v1/health', { headers: { 'X-Sync-Key': KEY } })).status === 200);
  ok('an unknown route with no key is refused before it is a 404',
     (await fetch(base + '/v1/nope')).status === 401);

  // A browser navigating to a URL cannot send a header, so the viewer page is
  // the one exemption. It reads no LiDAR; the fetches it then makes are gated.
  ok('the viewer page loads without a key, because a navigation cannot carry one',
     (await fetch(base + '/scene')).status === 200);
  ok('a body of the wrong shape is refused',
     (await post('/obstacles', { obstacles: 'not an array' })).status === 400);
  ok('a method the protocol does not use is refused',
     (await fetch(base + '/obstacles', { method: 'DELETE', headers: { 'X-Sync-Key': KEY } })).status === 405);

  // Last write wins, across the wire, the way two devices actually meet.
  await post('/obstacles', { obstacles: [{ ...box, height: 9, updatedAt: T - 3000 }] });
  body = await (await post('/obstacles', { obstacles: [{ ...box, height: 2, updatedAt: T - 3500 }] })).json();
  ok('an older edit loses to a newer one already stored', body.obstacles[0].height === 9);

  body = await (await post('/obstacles',
    { obstacles: [{ id: 'boxaaa', deleted: true, updatedAt: T - 2000 }] })).json();
  ok('and a tombstone travels like any other write', body.obstacles[0].deleted === true);

  res = await fetch(base + '/obstacles', { headers: { 'X-Sync-Key': KEY } });
  ok('GET reads a list back without writing', (await res.json()).obstacles.length === 1);

  await new Promise((r) => server.close(r));
  rmSync(dir, { recursive: true, force: true });
}

console.log('\nrough model');
{
  const t = createScene(0, 0);
  ok('grid is half-metre', CELL_M === 0.5 && GRID === 1000);

  // Ground at 100 m, a 20 m block, a tree, and a hole standing in for water.
  for (let dy = 0; dy < 500; dy += 0.5) {
    for (let dx = 0; dx < 500; dx += 0.5) {
      if (dx > 200 && dx < 260 && dy > 200 && dy < 260) continue;   // the hole
      t.addPoint(dx, dy, 100, 2);
    }
  }
  for (let dy = 300; dy < 320; dy += 0.5) {
    for (let dx = 300; dx < 320; dx += 0.5) t.addPoint(dx, dy, 120, 6);
  }
  t.addPoint(400, 400, 118, 5);
  t.addPoint(50, 50, 1e5, 7);                                        // noise

  const built = t.finish();
  ok('produces a model', Boolean(built));
  const { height, kind, stats } = built;
  ok('one height and one class per cell',
     height.length === GRID * GRID && kind.length === GRID * GRID);

  const at = (dx, dy) => Math.floor((500 - dy) / CELL_M) * GRID + Math.floor(dx / CELL_M);
  ok('base is the lowest measured point', Math.abs(stats.base - 100) < 0.01, String(stats.base));
  ok('noise never becomes the base or the roof', stats.relief < 100, String(stats.relief));
  ok('flat ground is zero above base', height[at(50, 100)] === 0, String(height[at(50, 100)]));
  ok('a 20 m block reads as 20 m in centimetres',
     height[at(310, 310)] === 2000, String(height[at(310, 310)]));

  ok('a roof is classified as building', kind[at(310, 310)] === KIND.building);
  ok('ground is classified as ground', kind[at(50, 100)] === KIND.ground);
  ok('a tree is classified as vegetation', kind[at(400, 400)] === KIND.vegetation);

  // The hole: filled so the mesh is continuous, but still marked unmeasured so
  // the viewer can say so rather than presenting a guess as a measurement.
  ok('a hole is filled rather than left as a canyon',
     Math.abs(height[at(230, 230)] - 0) < 50, String(height[at(230, 230)]));
  ok('and is still marked as not measured', kind[at(230, 230)] === KIND.none);
  ok('the fill is flat, not a slope across the hole',
     Math.abs(height[at(215, 230)] - height[at(245, 230)]) <= 2,
     `${height[at(215, 230)]} vs ${height[at(245, 230)]}`);
  ok('counts what it had to invent', stats.kinds.guessed > 10000, String(stats.kinds.guessed));
  ok('and what it actually saw', stats.kinds.building > 1000 && stats.kinds.ground > 100000);
}

console.log('\northophoto');
{
  const dir = mkdtempSync(join(tmpdir(), 'ortho-'));
  const reply = (bytes, type = 'image/jpeg') => ({
    ok: true, headers: { get: () => type },
    arrayBuffer: async () => new ArrayBuffer(bytes),
  });

  // A real photograph of a city carries about 0.24 bytes a pixel.
  let store = createOrthoStore({ dir, fetchImpl: async () => reply(985798) });
  const good = await store.fetchOrtho(1, 1);
  ok('keeps a real photograph', good.bytes === 985798);

  // The same service over a forest answers 200 with a blank white JPEG,
  // because JPEG has no alpha and no-data has to look like something.
  store = createOrthoStore({ dir, fetchImpl: async () => reply(115315) });
  let blank = null;
  try { await store.fetchOrtho(2, 2); } catch (e) { blank = e; }
  ok('rejects a blank tile', Boolean(blank), 'it was accepted');
  ok('and says it is absence, not failure', blank?.blank === true);

  // A WMS reports errors as a valid XML document with a 200.
  store = createOrthoStore({ dir, fetchImpl: async () => reply(900000, 'text/xml') });
  let xml = null;
  try { await store.fetchOrtho(3, 3); } catch (e) { xml = e; }
  ok('rejects an XML error dressed as an image', Boolean(xml) && !xml.blank);

  // A real transient failure is a failure, not an absence -- the difference
  // decides whether it is retried.
  store = createOrthoStore({ dir, fetchImpl: async () => ({ ok: false, status: 400 }) });
  let http = null;
  try { await store.fetchOrtho(4, 4); } catch (e) { http = e; }
  ok('a 400 is a failure and stays retryable', Boolean(http) && !http.blank);

  ok('the blank threshold sits between the two', 115315 / (ORTHO_PX * ORTHO_PX) < 0.06
     && 985798 / (ORTHO_PX * ORTHO_PX) > 0.06);
  rmSync(dir, { recursive: true, force: true });
}

console.log('\noverhead lines');
{
  // Tile 1196/577 -- Dominikowo. Local metres run 0..500 from its corner.
  const E0 = 577 * 500, N0 = 1196 * 500;
  const line = (rodzaj, kod, coords) => `<ot:OT_SULN_L>
    <ot:x_kod>${kod}</ot:x_kod>
    <ot:geometria><gml:Curve><gml:segments><gml:LineStringSegment>
      <gml:posList>${coords.map(([e, n]) => `${E0 + e} ${N0 + n}`).join(' ')}</gml:posList>
    </gml:LineStringSegment></gml:segments></gml:Curve></ot:geometria>
    <ot:rodzaj>${rodzaj}</ot:rodzaj>
  </ot:OT_SULN_L>`;

  const gml = `<x>${[
    line('SN', 'SULN03', [[100, 100], [400, 400]]),            // wholly inside
    line('n/n', 'SULN04', [[-4000, 250], [4000, 250]]),        // crosses right through
    line('WN', 'SULN02', [[9000, 9000], [9500, 9500]]),        // nowhere near
    line('LTK', 'SULN05', [[250, -4000], [250, 4000]]),        // crosses the other way
  ].join('')}</x>`;

  // A one-entry zip holding that GML, built with the app's own writer so the
  // reader is exercised for real rather than stubbed.
  const { zip } = await import('../../js/zip.js');
  const pkg = zip([{ name: 'PL/BDOT10k/PL__OT_SULN_L.xml', text: gml }]);

  const fetchImpl = async (url) => {
    if (url.includes('GetFeatureInfo')) {
      return { ok: true, text: async () => '<a href="https://x/bdot10k/32/3202_GML.zip">p</a>' };
    }
    return { ok: true, body: new Blob([pkg]).stream() };
  };

  const dir = mkdtempSync(join(tmpdir(), 'bdot-'));
  const store = createBdotStore({ dir, fetchImpl });
  const out = await store.linesFor(1196, 577);

  ok('resolves the powiat package from the index', out.powiat === '3202', String(out.powiat));
  ok('ignores a line that is nowhere near', !out.lines.some((l) => l.kind === 'WN'));
  ok('keeps the three that cross the tile', out.lines.length === 3, String(out.lines.length));

  const inside = out.lines.find((l) => l.kind === 'SN');
  ok('a line wholly inside keeps its shape', inside.points.length === 2
     && Math.abs(inside.points[0][0] - 100) < 0.5 && Math.abs(inside.points[1][0] - 400) < 0.5);

  // The one that matters: a SULN feature is often kilometres long, and drawn
  // whole it leaves the model it belongs to.
  const through = out.lines.find((l) => l.kind === 'n/n');
  const xs = through.points.map((p) => p[0]);
  ok('a line crossing the tile is clipped to it',
     Math.min(...xs) >= -26 && Math.max(...xs) <= 526, `${Math.min(...xs)}..${Math.max(...xs)}`);
  ok('and still crosses the whole width', Math.max(...xs) - Math.min(...xs) > 500);

  // Voltage decides the height, the same way the OSM importer does it.
  ok('medium voltage stands where the app says medium voltage stands',
     inside.height === LINE_KIND.SN.height && inside.height > 10);
  ok('low voltage stands lower', through.height === LINE_KIND['n/n'].height
     && through.height < LINE_KIND.SN.height);
  ok('every line is labelled by what it carries',
     out.lines.every((l) => /voltage|telecom|overhead/.test(l.label)));

  // The package is tens of megabytes and one entry of it is 182 MB inflated.
  const again = await store.linesFor(1196, 577);
  ok('the package is fetched once and kept', again.lines.length === out.lines.length);

  rmSync(dir, { recursive: true, force: true });
}

console.log('\nbuildings with walls (LoD1 CityGML)');
{
  // One LoD1 solid, cut down from 0264_M-33-35-A-c-4-3.gml but with a footprint
  // made deliberately NOT square: 20 m of easting by 5 m of northing. A square
  // one would pass with the axes swapped, which is the mistake this guards.
  const solid = (rings) => `<bldg:Building gml:id="ID-TEST-1">
      <bldg:roofType>1000</bldg:roofType><bldg:lod1Solid><gml:Solid>
      ${rings.map((r) => `<gml:surfaceMember><gml:Polygon><gml:exterior>
        <gml:LinearRing><gml:posList>${r}</gml:posList></gml:LinearRing>
      </gml:exterior></gml:Polygon></gml:surfaceMember>`).join('')}
      </gml:Solid></bldg:lod1Solid></bldg:Building>`;
  const xml = solid([
    // footprint at 120.00, easting 362000..362020, northing 362500..362505
    '362000 362500 120 362020 362500 120 362020 362505 120 362000 362505 120 362000 362500 120',
    // one wall, carrying the roof height
    '362000 362500 120 362020 362500 120 362020 362500 132.5 362000 362500 132.5 362000 362500 120',
  ]);
  const [b] = parseBuildings(xml);

  // The load-bearing assertion. posList is EASTING first -- measured against
  // our own LiDAR, 73% of centroids on a building cell and a median 0.55 m
  // between roof and surface, against 16% and 17.15 m for the other reading.
  const es = b.ring.map(([e]) => e);
  const ns = b.ring.map(([, n]) => n);
  ok('a footprint is read easting first', Math.max(...es) - Math.min(...es) === 20
     && Math.max(...ns) - Math.min(...ns) === 5,
     `${Math.max(...es) - Math.min(...es)} x ${Math.max(...ns) - Math.min(...ns)}`);
  ok('the ring does not repeat its closing point', b.ring.length === 4, String(b.ring.length));
  ok('the base is the footprint height', b.base === 120, String(b.base));
  ok('the top is the tallest vertex of the whole solid', b.top === 132.5, String(b.top));
  ok('the roof type survives', b.roof === '1000');

  // A wall is what this dataset is FOR, so a prism with no height is not a
  // building -- it is a footprint the source failed to extrude.
  const flat = parseBuildings(solid([
    '362000 362500 120 362020 362500 120 362020 362505 120 362000 362500 120',
  ]));
  ok('a solid with no height is dropped', flat.length === 0, String(flat.length));

  // Overlap, not containment: the building an aircraft at the edge of the tile
  // can hit is the one hanging over that edge.
  const straddling = { e0: 362010, n0: 362400, e1: 362510, n1: 362900 };
  ok('a building over the edge of the box is kept',
     parseBuildings(xml, straddling).length === 1);
  ok('a building outside the box is not',
     parseBuildings(xml, { e0: 400000, n0: 400000, e1: 400500, n1: 400500 }).length === 0);

  // The index is a WMS GetFeatureInfo returning HTML, which is the only
  // published way to resolve a coordinate to a package. Recorded response.
  const html = `<table><tr><th>Jednostka</th><td>m. Wroc\u0142aw</td></tr>
    <tr><th>TERYT</th><td>0264</td></tr>
    <tr><th>Liczba budynk\u00f3w</th><td>63090</td></tr>
    <tr><td><a href="https://integracja.gugik.gov.pl/Budynki3D/pobierz.php?d=2&plik=powiaty/lod1/0264_gml.zip">Pobierz</a></td></tr></table>`;
  const pkg = await findBuildings(362219, 362939, {
    fetchImpl: async () => ({ ok: true, text: async () => html }),
  });
  ok('the index yields a package URL', pkg.url.endsWith('0264_gml.zip'), pkg.url);
  ok('and the unit it covers', pkg.teryt === '0264' && /Wroc/.test(pkg.unit), `${pkg.teryt} ${pkg.unit}`);
  ok('LoD1 by default, because LoD2 does not cover Wroclaw', pkg.lod === 'lod1');

  // The height swap: a LoD1 roof is the EAVES and an aircraft crosses the
  // ridge, so the roof is re-measured from this tile's own raster.
  {
    const G = 20, CELL = 0.5, TILE = G * CELL;   // a 10 m toy tile
    const height = new Uint16Array(G * G);
    const kind = new Uint8Array(G * G);
    const surface = { height, kind, base: 100, grid: G, cellMetres: CELL, tileMetres: TILE };
    // A 4 m square footprint in the middle, standing on nothing in particular.
    const ring = [[3, 3], [7, 3], [7, 7], [3, 7]];
    const cellAt = (e, n) => Math.floor((TILE - n) / CELL) * G + Math.floor(e / CELL);
    // Whole footprint measured at 12 m, with one cell of it at 20 m.
    for (let e = 3.25; e < 7; e += CELL) {
      for (let n = 3.25; n < 7; n += CELL) {
        height[cellAt(e, n)] = 1200;
        kind[cellAt(e, n)] = 2;
      }
    }
    height[cellAt(5.25, 5.25)] = 2000;
    kind[cellAt(5.25, 5.25)] = 2;
    const m = measuredTop(ring, surface);
    ok('the roof is the tallest measured cell over the footprint', m.top === 120, String(m?.top));
    ok('and says what won it', m.kind === 2, String(m?.kind));

    // A tree over the roof beats the roof, because an aircraft hits the tree.
    height[cellAt(4.25, 4.25)] = 2600;
    kind[cellAt(4.25, 4.25)] = 3;
    const tree = measuredTop(ring, surface);
    ok('a tree standing over the roof raises it', tree.top === 126 && tree.kind === 3,
       `${tree.top} kind ${tree.kind}`);

    // The safety rule. A hole-filled cell is scene.js diffusing a height in
    // from the rim -- a guess -- and a guess must never set a clearance.
    height[cellAt(6.25, 6.25)] = 5000;
    kind[cellAt(6.25, 6.25)] = 0;
    const withHole = measuredTop(ring, surface);
    ok('a hole-filled cell cannot raise a roof, however tall it is',
       withHole.top === 126, String(withHole.top));
    ok('and the guessed cells are counted rather than hidden',
       withHole.guessed === 1, String(withHole.guessed));

    // Nothing measured at all is null, not zero: the caller keeps the model's
    // own height and says it did.
    kind.fill(0);
    ok('a footprint with nothing measured in it returns null',
       measuredTop(ring, surface) === null);
    ok('and no surface at all returns null too', measuredTop(ring, null) === null);

    // A footprint off the tile measures nothing rather than reading edge cells.
    kind.fill(2);
    ok('a footprint off the tile measures nothing',
       measuredTop([[60, 60], [64, 60], [64, 64], [60, 64]], surface) === null);
  }

  // No link in the fragment means no coverage, and that is not an error.
  const none = await findBuildings(362219, 362939, {
    fetchImpl: async () => ({ ok: true, text: async () => '<table></table>' }),
  });
  ok('no package is null rather than a throw', none === null);
}

console.log('\nthe survey as points');
{
  const { createPointSet } = await import('../src/points.js');
  const { rgbOffset } = await import('../src/laz.js');
  ok('colour sits after the GPS time in format 3', rgbOffset(3) === 28 && rgbOffset(1) === null);

  const set = createPointSet({ e: 1000, n: 2000, r: 10 });
  set.addPoint(1003, 2004, 251.25, 2, 0x8000, 0x4000, 0xff00);   // 5 m out: kept
  set.addPoint(1011, 2000, 250, 2, 0, 0, 0);                     // 11 m out: dropped
  set.addPoint(1000, 2000, 250, 7, 0, 0, 0);                     // noise: dropped
  set.addPoint(999.5, 1999, 250, 5, 0x1000, 0x1000, 0x1000);
  const { body, meta } = set.finish();
  ok('only points inside the disc, and never noise', meta.count === 2);
  ok('positions in centimetres from the centre', body.readInt16LE(0) === 300 && body.readInt16LE(2) === 400);
  ok('heights in centimetres above the lowest kept', body.readUInt16LE(4) === 125 && body.readUInt16LE(14) === 0 && meta.zBase === 250);
  ok('16-bit colour comes down to 8', body[6] === 0x80 && body[7] === 0x40 && body[8] === 0xff);
  ok('and the class rides along', body[9] === 2 && body[19] === 5);

  // Voxels: a second return in the same 25 cm cube adds nothing, one 30 cm
  // away is kept -- the doubled flight strips go, the surface stays.
  const vox = createPointSet({ e: 0, n: 0, r: 10, voxel: 0.25 });
  vox.addPoint(1.01, 1.01, 100.01, 2);
  vox.addPoint(1.05, 1.02, 100.05, 2);   // same cube: dropped
  vox.addPoint(1.31, 1.01, 100.01, 2);   // next cube east: kept
  vox.addPoint(1.01, 1.01, 100.31, 5);   // the cube above: kept
  ok('one point per voxel', vox.finish().meta.count === 3);

  // Over budget after the voxels: thinned evenly to about the budget, the
  // same points every time.
  const many = () => {
    const s2 = createPointSet({ e: 0, n: 0, r: 50, voxel: 0.25, maxPoints: 1000 });
    for (let i = 0; i < 4000; i++) s2.addPoint((i % 63) - 31, Math.floor(i / 63) - 31, 100, 2);
    return s2.finish();
  };
  const a = many(), b = many();
  ok('a budget still caps the count', Math.abs(a.meta.count - 1000) < 100, String(a.meta.count));
  ok('deterministically', a.body.equals(b.body));
}

console.log('\nPortugal: DGT surface and ground');
{
  const { createDgtStore, dgtBox, tileId, encodeGrid } = await import('../src/dgt.js');
  ok('tile 159018 is the square whose north-west corner is (-41000, -282000)',
     tileId(-41000, -283000) === '159018' && tileId(-40000.5, -282000.5) === '159018' && tileId(-39999, -283500) === '160017');
  // A 1 km tile, 0.5 m cells, as DGT's rasters read: ground 10 m, one 0.5 m
  // chimney 30 m up on a 12 m roof, and a strip of sea (-3.4e38) along the
  // south edge.
  const N = 2000;
  const NO = -3.4028234663852886e38;
  const S = new Float32Array(N * N).fill(10);
  const T = new Float32Array(N * N).fill(10);
  for (let r = 400; r < 420; r++) for (let c = 600; c < 620; c++) S[r * N + c] = 12;
  S[410 * N + 611] = 30;
  for (let r = 1990; r < N; r++) for (let c = 0; c < N; c++) { S[r * N + c] = NO; T[r * N + c] = NO; }
  const load = async (kind, id) => (id === '159018'
    ? { z: kind === 'MDS' ? S : T, w: N, h: N, ox: -41000, oy: -282000 } : null);
  const store = createDgtStore({ dir: null, load });
  const g = await store.grid(dgtBox({ e0: -41000, n0: -283000, e1: -40000, n1: -282000 }));
  const at = (e, n) => { const c = Math.floor(e + 41000), r = Math.floor(-282000 - n); return [g.surface[r * 1000 + c] / 10, g.ground[r * 1000 + c] / 10]; };
  ok('read as 1 m cells from 0.5 m', g.cols === 1000 && g.rows === 1000 && g.found === 1);
  // The chimney is one 0.5 m cell: pooled by the max it survives at 1 m.
  ok('a chimney narrower than a cell is kept, not averaged away', at(-41000 + 305.7, -282000 - 205.2)[0] === 30, String(at(-40694.3, -282205.2)));
  ok('the roof around it reads 12 m', at(-41000 + 302.5, -282000 - 201.5)[0] === 12);
  ok('and the ground under it 10 m', at(-41000 + 302.5, -282000 - 201.5)[1] === 10);
  ok('the sea mask is sea level, not a hole', at(-40500, -282999)[0] === 0 && at(-40500, -282999)[1] === 0);
  const off = await store.grid(dgtBox({ e0: -39000, n0: -283000, e1: -38500, n1: -282500 }));
  ok('a tile not on disk is no data at all, not sea', off.found === 0 && off.surface.every((v) => v === -32768));
  ok('a box past 2 km is not served', dgtBox({ e0: 0, n0: 0, e1: 2500, n1: 10 }) === null);
  const buf = encodeGrid(g);
  const hl = buf.readUInt32LE(0);
  const head = JSON.parse(buf.subarray(4, 4 + hl).toString());
  ok('the wire header says what follows', head.cols === 1000 && head.unit === 'dm' && buf.length === 4 + hl + ((4 + hl) % 2) + 4 * 1000 * 1000);
}

console.log('\nGUGiK NMT grid (src/dtm.js)');
{
  // GUGiK pads what it lacks with 0 and declares no NODATA: read as ground,
  // that was a 116.7 m pit under a Wroclaw street, and a phantom slope.
  const g = parseAsciiGrid(withNodata('ncols 2\nnrows 1\nxllcorner 0\nyllcorner 0\ncellsize 5\n116.6 0\n'));
  ok('a zero GUGiK did not have is a hole, not sea level', g.z[0] > 116 && Number.isNaN(g.z[1]));
  ok('a grid that declares its own NODATA is left alone', withNodata('ncols 1\nNODATA_value -9999\n').includes('-9999') && !withNodata('ncols 1\nNODATA_value -9999\n').includes('NODATA_value 0'));
}

console.log(`\n${fails === 0 ? 'ALL PASS' : `${fails} FAILURES`}`);
process.exit(fails ? 1 : 0);
