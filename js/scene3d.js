// The 3D view: the ground, with the mission inside it.
//
// The best ground known -- the photogrammetric mesh or the national LiDAR in
// Poland, a terrain grid in Sicily and Portugal, the map's photo laid flat
// anywhere else (loadFlat) -- with the flight in the same space. What the
// aircraft would hit is what you can see it nearly hitting.
//
// It is the only 3D renderer. A canvas one (js/view3d.js) drew the flat photo
// until 2026-11-15, with its own frustums, dots and colours, and the same
// mission looked different in each; it was deleted so that cannot recur.
// WebGL through three.js, loaded from a CDN the way Leaflet already is and
// only when the view is first opened.

import * as THREE from 'three';
import { MapControls } from 'three/addons/controls/MapControls.js';
// Wide lines, which WebGL cannot draw: `linewidth` on a LineBasicMaterial is
// ignored -- the spec lets a driver support only 1.0 and every desktop one
// does -- so the flight was a hairline however close you got to it. These draw
// each segment as a screen-space quad instead, which is why the material has
// to be told the size of the canvas, and re-told whenever it changes.
import { Line2 } from 'three/addons/lines/Line2.js';
import { LineGeometry } from 'three/addons/lines/LineGeometry.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { inPoland } from './puwg92.js';
import { tileRange, tileCount, tileBounds, mPerPx, TILE_PX } from './tiles.js';
import { groundAt, puwgToLocal, localToTile, drapeWire, stitch, localSampler, proj, setProjection, siteProjection, PUWG92_PROJ } from './surface.js';
import { serviceUrl, serviceHeaders } from './service.js';
import { PASS_COLOR, PASS_FALLBACK, LEG_COLOR, VERDICT_COLOR, TAP_COLOR, asHex } from './palette.js';
import { fov, orientation } from './camera.js';
// A local tangent frame, for when there is no mission to borrow one from.
import { frame } from './geo.js';

// How much ground round the flight, and how fine. The tile is 500 m of
// half-metre cells -- a million of them -- and a site is a couple of hundred
// metres, so cropping to the flight and its margin is both smaller and sharper
// than decimating the lot. The vertex cap is what keeps a big site from asking
// for ten million triangles: past it the step coarsens instead.
// How much ground around the flight. 60 m was the flight plus a shoulder, and
// on a small site in a dense block that put the camera at street level facing
// a wall with no neighbourhood behind it -- which is why the service's own
// viewer, which always draws the whole 500 m tile, looked so much better than
// this did. A site is usually tens of metres and the interesting hazards are
// the things around it, so the margin is now most of a tile.
const MARGIN_M = 200;
// Enough that the 200 m margin above stays at the survey's own half-metre
// cells instead of being halved to one metre. Measured over Cybulskiego 22,
// tile 725/724: the crop is 857x622 = 533k vertices with 54,936 wall triangles
// and takes 335 ms to build, against 214 ms for the same crop decimated to
// 1 m. 121 ms, once, on a view whose first tile is minutes of downloading --
// and a metre is the width of the things this picture exists to show.
const MAX_VERTS = 600_000;

// The heat colour ramp, once: the surface's heat texture is coloured from it
// in JS, and the points are coloured from it in GLSL generated from the same
// stops -- two renderings of one scale must not drift into two scales.
const HEAT_RAMP = [
  [0.00, [0.20, 0.05, 0.45]],
  [0.35, [0.62, 0.10, 0.55]],
  [0.60, [0.93, 0.27, 0.27]],
  [0.82, [0.99, 0.62, 0.15]],
  [1.00, [1.00, 0.95, 0.60]],
];
const glslVec = (c) => `vec3(${c.map((v) => v.toFixed(3)).join(', ')})`;
const HEAT_RAMP_GLSL = `
  vec3 heatRamp(float t) {
${HEAT_RAMP.slice(1).map(([t1, c1], i) => {
    const [t0, c0] = HEAT_RAMP[i];
    return `    if (t <= ${t1.toFixed(3)}) return mix(${glslVec(c0)}, ${glslVec(c1)}, (t - ${t0.toFixed(3)}) / ${(t1 - t0).toFixed(3)});`;
  }).join('\n')}
    return ${glslVec(HEAT_RAMP.at(-1)[1])};
  }`;

// A step between neighbouring cells this big is a vertical face rather than a
// slope. Same 1.75 m the service's viewer defaults its "mark walls at" slider
// to -- see the vertex shader in server/public/scene.html, which these two
// rules are deliberately a copy of.
const WALL_STEP_M = 1.75;
const KIND_BUILDING = 2;

// The same four the map uses, so a red line is a red line in both pictures.
const WIRE_COLOUR = {
  WN: 0xff5d5d, SN: 0xff9c3d, 'n/n': 0xffd85e, LTK: 0x6aa9ff,
};

// A cell's classification, for when there is no orthophoto to drape -- which is
// most of the country, outside the towns.
//
// These were dark and desaturated on the reasoning that this is data and not a
// rendering. Daylight values now. A view you do not want to look at is a view
// you will not check your flight against, and being pretty costs nothing here:
// the classification is a flat lookup either way.
// Ground is stone and not grass, on purpose. Lawn green there was the first
// thing tried and it painted the Rynek's paving as a meadow -- the LiDAR class
// means "bare earth", which is a field, a car park or a market square alike,
// and vegetation is a class of its own that this one is precisely not.
const KIND_COLOUR = [
  [0.60, 0.58, 0.55],   // none, guessed by filling a hole
  [0.70, 0.66, 0.58],   // ground
  [0.82, 0.78, 0.72],   // building
  [0.37, 0.55, 0.33],   // vegetation
  [0.38, 0.56, 0.72],   // water
];

// ASPRS classes onto KIND_COLOUR: ground, low/medium/high vegetation,
// building, water. Anything else is the "none" grey.
const ASPRS_KIND = { 2: 1, 3: 3, 4: 3, 5: 3, 6: 2, 9: 4 };

const POLL_MS = 4000;
const GIVE_UP_MS = 240_000;   // a cold scene is minutes; see js/heights.js

async function ask(path, { signal } = {}) {
  const res = await fetch(`${serviceUrl()}${path}`, { headers: serviceHeaders(), signal });
  return res;
}

// The service answers 202 while it builds, which for new ground means pulling
// hundreds of megabytes of LiDAR from GUGiK. Never a held-open request -- the
// tunnel in front of it cuts one at about 100 s -- so poll, and say so.
async function poll(path, { onWait, signal } = {}) {
  const until = Date.now() + GIVE_UP_MS;
  let told = false;
  for (;;) {
    const res = await ask(path, { signal });
    if (res.status === 200) return res;
    if (res.status !== 202) {
      const why = await res.json().catch(() => ({}));
      throw new Error(why.error ?? `the service answered ${res.status}`);
    }
    if (Date.now() > until) throw new Error('the survey is still building — try again shortly');
    if (!told) { told = true; onWait?.(); }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

export function createScene3D(canvas) {
  let renderer = null;
  let scene = null;
  let camera = null;
  let controls = null;
  let missionGroup = null;
  let wireGroup = null;
  // The other saved plans switched on in the Plans pane, and their own group so
  // clearing the flight does not take them with it. Same list js/app.js hands
  // the map and the flat 3D -- one capture, three pictures of it.
  let capture = [];
  let captureGroup = null;
  let meshGroup = null;
  // Tile name -> Mesh, so a neighbour asked for twice is fetched once.
  const meshTiles = new Map();
  // The GROUND each loaded tile covers, in PUWG92 metres.
  //
  // The question this answers -- "do we already have the mesh over this point"
  // -- has to be asked BEFORE the request, because the tile's name only
  // arrives with the response and a pointless request for a tile already in
  // the scene costs the service ten seconds of unzipping.
  //
  // It was a set of 100 m cell keys, snapped from the point the tile was asked
  // for, and that was wrong in a way that looked exactly like the service
  // failing: the PADS are snapped to a grid measured from the takeoff point,
  // this was snapped to absolute PUWG eastings, and the two grids are offset
  // by whatever home is modulo 100 m. So clicking a square could snap into a
  // cell some other tile had claimed, the fetch was skipped as "already
  // loaded", and nothing happened -- no tile, no error, no message. Extents
  // cannot disagree with themselves.
  const meshCovers = [];    // { eMin, eMax, nMin, nMax }
  const covered = (lat, lon) => {
    const p = proj.fwd(lat, lon);
    return meshCovers.some((b) => p.east >= b.eMin && p.east <= b.eMax
      && p.north >= b.nMin && p.north <= b.nMax);
  };
  // The mesh is the picture wherever there is one, and the LiDAR heightfield is
  // the fallback where there is not -- which is most of the country. There is
  // no switch: coverage decides, and an option nobody can answer better than
  // the data can is not worth carrying.
  let meshMode = false;
  // Where the first mesh tile put its zero (meshDatum), in PUWG92 -- what the
  // points are levelled to when they are drawn over the mesh.
  let meshZero = null;
  let wirePaths = [];
  let groundSpec = null;
  let looksOn = true;
  let surfaceMesh = null;
  let surfaceDatum = NaN;   // the ground the surface was last built from
  let loaded = null;       // { tn, te, meta, height, kind, base }
  let mission = null;
  // The frame everything in this view is expressed in.
  //
  // Normally the mission's, because the flight is the point of the view. But
  // the ground is worth looking at BEFORE there is a flight -- "show me the
  // mesh where the map is looking" -- so with no mission an anchor frame
  // stands in, built by the app from wherever the map is pointed. Tile
  // vertices are baked into whichever frame was current when they loaded, so a
  // change of origin drops them; see setAnchor.
  let anchor = null;
  const frameOf = () => mission?.frame ?? anchor;
  const GROUND_NAMES = { dgt: 'DGT LiDAR 2024, 1 m', sitr: 'Regione Siciliana 2 m', tinitaly: 'TINITALY 10 m' };
  let hazard = null;
  let onStatus = () => {};
  let onMesh = () => {};
  let meshHazard = null;
  let outsideVerdict = null;   // the app's per-leg verdict, where this view does not judge (setVerdict)
  let framedMesh = false;
  let collisionMode = false;
  let onLevel = () => {};
  let onLevelDone = () => {};
  let onRadius = () => {};
  let chipBox = null;
  const chips = [];
  let running = false;
  let opening = false;
  let inFlight = null;

  // Painting what you want captured, on the surface itself. Cells on a fixed
  // PUWG92 grid so a stroke over ground already painted adds nothing twice,
  // and kept as lat/lon so the paint survives the frame moving under it --
  // which it does the moment the first stroke turns into a plan with its own
  // origin. `y` is the height the brush hit at, in this view's metres: the
  // only per-cell height this view has without a raycast per cell, and what
  // the relief of the painted thing is read from. See onPaint.
  const PAINT_CELL = 2;
  let paintOn = false;
  let painting = false;
  const painted = new Map();   // "e,n" -> { lat, lon, y }
  let paintDots = null;
  let onPaint = () => {};
  let heatOn = true;
  // The survey as its own points (server/src/points.js), drawn over the
  // raster surface wherever the service has them. The surface stays drawn
  // underneath as a backing -- alone, the points let the sky through between
  // them and the picture washed out pale blue -- and the brush raycasts
  // against it and the heat is measured on it. `raw` is kept so a change of
  // frame or datum re-places the same points.
  let cloud = null;          // { raw: Uint8Array, meta, points }
  let heightsVersion = 0;    // bumped per heights grid, for "measured against new ground"
  // Where the survey says a tree stands, for cutting the mesh's own trees out
  // under the survey's (treeMask). Shared by every mesh tile's material.
  const treeCut = {
    uTree: { value: null },
    uTreeBox: { value: new THREE.Vector4(0, 0, 1, 1) },
    uTreeOn: { value: 0 },
  };
  let cloudFor = null;       // the request it answers, so one place asks once
  let cloudOn = true;
  let onCloud = () => {};
  // What the view is waiting for, for the app to draw over the pane. The
  // toasts were the whole loading state, and a toast over an empty sky for the
  // minutes a first build takes read as broken. `{ stage, detail, frac, since,
  // minor }`: frac 0..1 when bytes are counted, null when only time is; since
  // is when an open-ended wait began; minor is a wait that does not block the
  // picture (the points, over a surface already drawn). null when idle.
  let onLoading = () => {};
  const pointHeatOn = { value: 0 };
  let clearM = 3;   // the clearance the flight check judges against; setClearance
  let userMoving = false;
  let onViewMove = () => {};
  // Which the points show: the painted selection, or the heat. Forced on
  // while a stroke is in progress -- you see what you are painting.
  const selOn = { value: 0 };
  let selView = false;
  // Where the camera was last placed from: the frame origin and datum it was
  // expressed in, so a rebuild in a new frame can move it rather than reset it.
  let viewSet = null;
  // Shared by every surface material this view builds: buildSurface makes a
  // new one per tile load, and the heat must not fall off when it does.
  const heatU = {
    uHeat: { value: null },
    uHeatBox: { value: new THREE.Vector4(0, 0, 1, 1) },
    uHeatOn: { value: 0 },
    // 1 while the points are drawn over the surface: it darkens to a backing
    // and is pushed back in depth (polygonOffset, see applyBacking) so the
    // points on a wall -- level with the surface's own wall -- win the depth
    // test instead of vanishing into it.
    uBacking: { value: 0 },
  };

  function boot() {
    if (renderer) return;
    renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
    scene = new THREE.Scene();
    // A sky, not a void. The clear colour was the app's own near-black panel
    // colour, which hung the model in an empty room and left nothing to tell
    // you which way was up in a view you orbit by hand. The horizon does that.
    scene.background = sky();
    camera = new THREE.PerspectiveCamera(55, 1, 1, 8000);
    // Map-style, the way Google Maps' 3D handles: left-drag slides the ground
    // under the cursor, right-drag (or Ctrl/Shift + left) turns and tilts,
    // the wheel zooms towards whatever the cursor is over. This was an orbit
    // camera -- left-drag rotated about a fixed point, the wheel zoomed into
    // the middle of the screen -- and on 2026-11-13 over Lagos Andrzej asked for
    // it to behave like Google Maps instead: pan was a right-drag nobody
    // finds, and zooming at a cliff edge flew past it into the middle.
    controls = new MapControls(camera, canvas);
    controls.screenSpacePanning = false;   // slide along the ground, not the screen
    controls.zoomToCursor = true;
    controls.zoomSpeed = 2;                // ~12% a wheel notch was a crawl next to Google Maps
    // A touchpad needs two gains, because a Mac touchpad sends two different
    // wheels. A pinch arrives as ctrl+wheel, with deltas Chrome sizes so that
    // exp(-sum/100) is the pinch's scale; the controls multiply those by 10,
    // and at zoomSpeed 2 a pinch that doubles fingers' spread zooms ~2x --
    // right as it is. A two-finger scroll arrives as plain pixels, ~100 a
    // flick, and at zoomSpeed 2 that is 10% a flick: zooming out from a roof
    // (100 m) to the town (2 km) took ~30 flicks, the "super slow zoom out"
    // of 2026-11-14. At 9 a flick of 150 px doubles, as near Google Maps.
    // Set before the controls read it: a capture listener on the same canvas
    // runs ahead of their bubbling one.
    canvas.addEventListener('wheel', (e) => { controls.zoomSpeed = e.ctrlKey ? 2 : 9; },
      { capture: true, passive: true });
    controls.minDistance = 8;              // not inside a roof
    controls.maxDistance = 4000;           // not off into space past the loaded ground
    controls.maxPolarAngle = Math.PI / 2 - 0.02;   // never under the ground
    // Drawn on demand, from the controls' own change event -- no animation
    // loop. Two reasons, and the second one bit: a loop spins the GPU while
    // nobody is moving anything, and requestAnimationFrame does not fire in a
    // window that is not being painted, which is exactly how this gets driven
    // under test.
    //
    // Damping is off BECAUSE of that. It needs a frame after the last input to
    // settle, so it only works inside a loop -- and wired to a change event it
    // is an infinite recursion, because update() emits change. Which is the
    // bug this comment is standing on: "Maximum call stack size exceeded", the
    // first time the view was ever opened.
    controls.enableDamping = false;
    controls.addEventListener('change', () => {
      render();
      scheduleRedrape();
      // Only a move YOU made: the controls bracket every user gesture --
      // wheel included -- with start and end, and lookAt's update() is not
      // one. Without the distinction a linked map moving the view would be
      // told the view moved, and move the map back.
      if (userMoving) onViewMove();
    });
    controls.addEventListener('start', () => { userMoving = true; });
    // OrbitControls fires `end` on EVERY pointer release, the end of a paint
    // stroke included, with no `start` before it -- and treating that as a
    // move re-centred the linked map on each stroke. Only an end that closes
    // a real gesture counts.
    controls.addEventListener('end', () => {
      if (!userMoving) return;
      userMoving = false;
      onViewMove();
    });
    // The chips live over the canvas, and a drag on one is not an orbit.
    // A compass, as on Google Maps: the needle points north as the view
    // turns, and a click turns it back to north-up -- tilt and zoom kept.
    // Asked for on 2026-11-13 once right-drag could turn the view: there was
    // no way back to the orientation the map pane is drawn in.
    compass = document.createElement('button');
    compass.type = 'button';
    compass.className = 'compass3d';
    compass.title = 'Turn back to north up';
    compass.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 15 12H9z" fill="#e5484d"/>'
      + '<path d="M12 21 9 12h6z" fill="currentColor"/></svg>';
    compass.addEventListener('click', northUp);
    // Beside it, Google Maps' other two: turn 45 degrees either way, and tilt
    // between straight down and a 45 degree look across the ground. Ctrl-drag
    // is not something anybody guesses; buttons are.
    const navBox = document.createElement('div');
    navBox.className = 'nav3d';
    const btn = (label, title, fn) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.title = title;
      b.addEventListener('click', fn);
      return b;
    };
    navBox.append(
      btn('\u21BA', 'Turn left 45\u00B0', () => turnBy(Math.PI / 4)),
      compass,
      btn('\u21BB', 'Turn right 45\u00B0', () => turnBy(-Math.PI / 4)),
      btn('3D', 'Tilt: straight down / at an angle', toggleTilt),
    );
    canvas.parentElement?.append(navBox);
    chipBox = document.createElement('div');
    chipBox.id = 'levelchips';
    canvas.parentElement?.append(chipBox);
    globalThis.addEventListener('pointermove', moveChip);
    globalThis.addEventListener('pointerup', endChip);
    globalThis.addEventListener('pointercancel', endChip);
    // Ring drags end wherever the pointer happens to be, which is regularly
    // outside the canvas -- the same reason the chip handlers are global.
    globalThis.addEventListener('pointermove', moveRing);
    globalThis.addEventListener('pointerup', endRing);
    globalThis.addEventListener('pointercancel', endRing);
    globalThis.addEventListener('pointerup', endPaint);
    globalThis.addEventListener('pointercancel', endPaint);

    canvas.addEventListener('pointerdown', meshDown);
    canvas.addEventListener('pointermove', meshMove);
    canvas.addEventListener('click', meshClick);
    // No lights. The surface shades itself -- see surfaceMaterial() -- and
    // everything else in this scene is lines and points, which are unlit.
    //
    // A HemisphereLight used to be here and it is what made this view so much
    // worse than the service's own viewer on a dense street: its fill is keyed
    // to how far a normal points at the sky, so every facade collapsed towards
    // the ground-bounce colour, and in a city block seen from a low camera
    // almost everything you look at IS a facade.
  }

  // The one shading rule in this view, and the reason it is a string: the
  // surface and the buildings must be lit identically or a wall reads as a
  // different material from the roof it holds up, and they are different
  // shaders because one samples a photograph and the other has nothing to
  // sample. Straight from server/public/scene.html.
  const LAMBERT_GLSL = `
    // The viewer's SUN, in the same frame: x east, y up, z south.
    const vec3 SUN = normalize(vec3(0.45, 0.8, 0.35));
    float lambert(vec3 n) {
      return 0.42 + 0.58 * max(dot(normalize(n), SUN), 0.0);
    }`;

  // Relief: the ground drawn from its own heights instead of a photograph --
  // SharpMap's approach (sharpmap.com: "slope and terrain shading combined in
  // one layer"), and why their map stays sharp at any zoom: there is no
  // picture to run out of, and the 0.5 m heights shade at any scale. Hillshade
  // lit from the north-west, as maps are, tinted by slope in the avalanche
  // classes -- 30, 35, 40 and 45 degrees and up -- which in a city makes
  // every wall the colour of the steepest class. In WORLD space (x east, y up,
  // z south), so the relief does not turn as the camera orbits.
  const reliefU = { uRelief: { value: 0 } };
  const RELIEF_GLSL = `
    uniform float uRelief;
    // From the north-west, as maps are lit (x east, y up, z south).
    const vec3 RELIEF_SUN = normalize(vec3(-0.5, 0.7, -0.5));
    vec3 relief(vec3 n) {
      n = normalize(n);
      if (n.y < 0.0) n = -n;
      float slope = degrees(acos(clamp(n.y, 0.0, 1.0)));
      float shade = max(dot(n, RELIEF_SUN), 0.0);
      vec3 tint = vec3(0.94, 0.93, 0.90);
      if (slope >= 45.0) tint = vec3(0.62, 0.42, 0.78);
      else if (slope >= 40.0) tint = vec3(0.92, 0.36, 0.33);
      else if (slope >= 35.0) tint = vec3(0.96, 0.62, 0.30);
      else if (slope >= 30.0) tint = vec3(0.97, 0.86, 0.42);
      return tint * (0.30 + 0.70 * shade);
    }`;

  // Re-drape at the scale you are actually looking at.
  //
  // This is what makes zooming in worth doing. The picture is a fixed number
  // of pixels over whatever patch it covers, so zooming into a whole-tile
  // drape just magnifies 24 cm pixels while the map beside it keeps fetching
  // sharper tiles. Settling the camera asks for the ground now in shot, at the
  // zoom the map itself would use for that scale.
  //
  // On settling, not on moving: composing is up to 160 tile fetches and a
  // 2048-square canvas, and doing that per frame of a drag would be absurd.
  let redrapeAt = 0;
  let redraping = false;

  function visibleBox() {
    if (!loaded?.meta || !camera || !controls) return null;
    const span = loaded.meta.tileMetres;
    // What the camera can see of the ground plane, as a square about the point
    // it is looking at. A square, and generous, because an oblique camera sees
    // a trapezoid running off towards the horizon and there is no point being
    // clever about a bound that only decides how much picture to fetch.
    const dist = camera.position.distanceTo(controls.target);
    const half = Math.max(30, dist * Math.tan((camera.fov * Math.PI) / 360) * 1.4);
    // controls.target is in the mission's local frame and the drape is in the
    // tile's, so it has to come back the other way. three.js z is south.
    if (!loaded.toTile) return null;
    const { e, n } = loaded.toTile(controls.target.x, -controls.target.z);
    const clamp = (v) => Math.max(0, Math.min(span, v));
    const box = {
      e0: clamp(e - half), n0: clamp(n - half),
      e1: clamp(e + half), n1: clamp(n + half),
    };
    if (box.e1 - box.e0 < 20 || box.n1 - box.n0 < 20) return null;
    return box;
  }

  function scheduleRedrape() {
    if (!loaded?.meta || !groundSpec?.url) return;
    const at = ++redrapeAt;
    setTimeout(async () => {
      if (at !== redrapeAt || redraping || !running) return;
      const box = visibleBox();
      if (!box) return;
      const have = loaded.orthoBox;
      // Only when it would actually be sharper, or when the patch has moved
      // off what is drawn. Otherwise every nudge of the mouse refetches the
      // same picture.
      const want = (box.e1 - box.e0) / 2048;
      const sharper = !loaded.orthoMpp || want < loaded.orthoMpp * 0.7;
      const outside = !have || box.e0 < have.e0 - 1 || box.e1 > have.e1 + 1
        || box.n0 < have.n0 - 1 || box.n1 > have.n1 + 1;
      if (!sharper && !outside) return;
      redraping = true;
      try {
        const got = await basemapTexture(loaded.meta, box);
        if (!got || at !== redrapeAt) return;
        setPatch(got);
      } catch (e) { console.warn('re-drape failed:', e); } finally { redraping = false; }
    }, 350);
  }

  // The sharp patch, swapped in over the wide layer. The first drape is both
  // (drape), so the old patch is disposed only when it is not also the wide
  // layer under everything.
  function setPatch(got) {
    if (loaded.ortho !== loaded.wide) loaded.ortho?.dispose?.();
    loaded.ortho = got.tex;
    loaded.orthoBox = got.box;
    loaded.orthoMpp = got.metresPerPixel;
    if (surfaceMesh) {
      const u = surfaceMesh.material.uniforms;
      u.uOrtho.value = got.tex;
      u.uHasOrtho.value = 1;
      u.uPatch.value = patchUv();
      u.uWide.value = loaded.wide ?? null;
      u.uHasWide.value = loaded.wide ? 1 : 0;
    }
    cloudOrtho();
    render();
  }

  // Where the drape sits, as the tile-wide UV rect the shader needs.
  function patchUv() {
    const span = loaded?.meta?.tileMetres ?? 1;
    const b = loaded?.orthoBox;
    if (!b) return new THREE.Vector4(0, 0, 1, 1);
    return new THREE.Vector4(
      b.e0 / span, b.n0 / span,
      (b.e1 - b.e0) / span, (b.n1 - b.n0) / span,
    );
  }

  // The surface's own shader, which is the service viewer's fragment shader
  // ported: see server/public/scene.html. The two draw the same tile from the
  // same bytes and they should not disagree about what it looks like, so the
  // rules here are its rules and the constants here are its constants.
  //
  // Why not a stock material. Three of the four things this does are per
  // FRAGMENT -- how much of this face is vertical, was anything measured here,
  // and shade a photograph that already contains its own sunlight. A
  // MeshLambertMaterial can do the last one (ambient PI*0.42 plus a
  // directional PI*0.58 reproduces the expression below exactly), but the
  // other two need to blend inside a triangle, and the version of this that
  // tried to do it by splitting the mesh into two materials painted 40% of its
  // brown onto surfaces that were not walls at all.
  //
  // It also puts the lighting where you can read it. There are no lights in
  // this scene now: everything else drawn here is lines and points, which are
  // unlit, so the surface carrying its own one-line shading rule is the whole
  // of it.
  function surfaceMaterial() {
    return new THREE.ShaderMaterial({
      uniforms: {
        uOrtho: { value: loaded.ortho ?? null },
        uHasOrtho: { value: loaded.ortho ? 1 : 0 },
        // The whole crop at the first drape's resolution, under the patch.
        uWide: { value: loaded.wide ?? null },
        uHasWide: { value: loaded.wide ? 1 : 0 },
        ...reliefU,
        // Which part of the tile the picture covers, in the tile's own 0..1
        // UV space: origin then size. The whole tile is (0,0,1,1); a patch
        // draped at a higher zoom is a smaller rect inside it.
        uPatch: { value: patchUv() },
        ...heatU,
      },
      vertexShader: `
        attribute vec3 color;
        attribute float aWall;
        attribute float aKind;
        varying vec2 vUv;
        varying vec3 vColor, vNormal2;
        varying float vWall, vKind;
        varying vec2 vLocal;
        varying vec3 vNormalW;
        varying float vVeg, vWater;
        void main() {
          vUv = uv;
          vLocal = vec2(position.x, -position.z);
          vColor = color;
          vWall = aWall;
          vKind = aKind;
          // As weights, not by interpolating the class: across a triangle from
          // ground (1) to a tree (3) the class passes through 2, building, and
          // the canopy's edges came out in the slope colours.
          vVeg = abs(aKind - 3.0) < 0.5 ? 1.0 : 0.0;
          vWater = abs(aKind - 4.0) < 0.5 ? 1.0 : 0.0;
          vNormal2 = normalMatrix * normal;
          vNormalW = mat3(modelMatrix) * normal;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }`,
      fragmentShader: `
        uniform sampler2D uOrtho;
        uniform int uHasOrtho;
        uniform vec4 uPatch;
        uniform sampler2D uWide;
        uniform int uHasWide;
        uniform sampler2D uHeat;
        uniform vec4 uHeatBox;
        uniform float uHeatOn;
        uniform float uBacking;
        varying vec2 vUv;
        varying vec3 vColor, vNormal2;
        varying float vWall, vKind;
        varying vec2 vLocal;
        varying vec3 vNormalW;
        varying float vVeg, vWater;

        ${LAMBERT_GLSL}
        ${RELIEF_GLSL}

        void main() {
          // No photo here means most of the country outside the towns, and
          // then the classification stands in -- one palette, KIND_COLOUR,
          // arriving as a vertex colour so it is not written twice.
          // Two layers: the whole crop at the first drape's resolution, and
          // the sharp patch fetched for what the camera is looking at. It was
          // the patch alone, so zooming in replaced the photo everywhere else
          // with the classification colours -- an island of picture in a
          // grey-green field (Kadzielnia, 2026-11-17).
          vec2 pUv = (vUv - uPatch.xy) / uPatch.zw;
          bool inPatch = pUv.x >= 0.0 && pUv.x <= 1.0 && pUv.y >= 0.0 && pUv.y <= 1.0;
          vec3 base = vColor;
          if (uHasWide == 1) base = texture2D(uWide, vUv).rgb;
          if (uHasOrtho == 1 && inPatch) base = texture2D(uOrtho, pUv).rgb;

          // Cells nothing was measured in -- the river, mostly, and 38% of
          // this tile -- read as a flat sheet, and saying so is better than
          // pretending the photo is ground truth.
          if (vKind < 0.5) base = mix(base, vec3(0.26, 0.45, 0.63), 0.22);

          // A wall is a smear: the survey was flown looking straight down, so
          // a vertical face has no pixels of its own and whatever the photo
          // puts there is the roof edge stretched down the side. Paint it as
          // unknown rather than dressing it up.
          base = mix(base, vec3(0.54, 0.42, 0.29), vWall * 0.88);

          // A photograph taken in sunlight already has the sun in it, so this
          // only gives the relief an edge: never below 0.42 of the photo,
          // never above it.
          vec3 lit = base * lambert(vNormal2) * (uBacking > 0.5 ? 0.45 : 1.0);
          // Ground nothing measured stays marked as such in relief too.
          // Trees are not slopes: this surface is the top of everything, and
          // every crown is a steep cone that the slope classes painted deep
          // purple until the forest was all you saw (Kadzielnia). So the
          // classification decides (server/src/scene.js KIND): vegetation is
          // shaded soft green with no slope classes, water blue, unmeasured
          // marked as such; ground and buildings keep them.
          if (uRelief > 0.5) {
            vec3 n = normalize(vNormalW);
            float shade = 0.30 + 0.70 * max(dot(n.y < 0.0 ? -n : n, RELIEF_SUN), 0.0);
            if (vVeg > 0.01) lit = vec3(0.62, 0.72, 0.56) * shade;
            else if (vWater > 0.01) lit = vec3(0.55, 0.70, 0.84) * shade;
            else lit = relief(vNormalW);
            if (vKind < 0.5) lit = mix(lit, vec3(0.26, 0.45, 0.63), 0.35);
            lit *= uBacking > 0.5 ? 0.45 : 1.0;
          }
          // The heat layer (setHeat): a texture over the local metres the
          // samples covered, alpha zero where no photo sees the ground -- so
          // the uncaptured is the plain survey, not a cold colour.
          if (uHeatOn > 0.5) {
            vec2 hUv = (vLocal - uHeatBox.xy) / (uHeatBox.zw - uHeatBox.xy);
            if (hUv.x >= 0.0 && hUv.x <= 1.0 && hUv.y >= 0.0 && hUv.y <= 1.0) {
              vec4 h = texture2D(uHeat, hUv);
              lit = mix(lit, h.rgb, h.a * 0.78);
            }
          }
          gl_FragColor = vec4(lit, 1.0);
        }`,
    });
  }

  // One image, loaded. Basemap tiles do send CORS headers -- measured, see the
  // note in js/tiles.js -- and without asking for it the canvas would be
  // tainted and could not become a WebGL texture at all.
  const loadTile = (url) => new Promise((done) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => done(img);
    img.onerror = () => done(null);
    img.src = url;
  });

  // Does this zoom hold real imagery here?
  //
  // Worth asking rather than declaring. ArcGIS answers a request past its own
  // coverage with an enlargement of the deepest real tile rather than an error,
  // so asking too deep costs four times the tiles for a blur -- and `maxNative`
  // in js/basemap.js is one number for the whole world, which the truth is not.
  // Measured 2026-09-09 through this very endpoint: zoom 21 exists over
  // Wroclaw, Krakow and the Tatras, and does not exist over rural Mazowieckie.
  //
  // The first attempt at this compared a tile against its parent enlarged and
  // called the higher zoom real if it carried a quarter more high-frequency
  // detail. It does work on a textured roof -- zoom 20 over Cybulskiego scored
  // 1.8x -- and it fails on a car park, because smooth ground has little
  // detail to carry at any resolution. It rejected native tiles and cost the
  // picture more than it saved. A service that will simply tell you is better
  // than a heuristic about pixels.
  //
  // Measured through this endpoint 2026-09-09, which shows the declared number
  // was wrong in BOTH directions:
  //
  //     Wroclaw Cybulskiego   z20 held   z21 held   z22 held
  //     rural Mazowieckie     z20 held   z21 NOT held
  //
  // So 21 was costing detail in the city and buying enlargements in the
  // countryside. Nothing here clamps to maxNative any more; the zoom is what
  // the output needs, bounded by the tile budget and by what is actually held.
  //
  // Cached per service, zoom and neighbourhood, and the PROMISE is cached, so
  // a run of re-drapes over the same ground asks once. A probe that fails
  // answers yes: not knowing must not cost detail.
  const probes = new Map();
  function nativeAt(z, x, y) {
    if (!groundSpec?.tilemap) return Promise.resolve(true);
    const key = `${groundSpec.url(0, 0, 0)}|${z}|${x >> 3}|${y >> 3}`;
    if (probes.has(key)) return probes.get(key);
    const job = fetch(groundSpec.tilemap(z, x, y, 2, 2))
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => !Array.isArray(j?.data) || j.data.some(Boolean))
      .catch(() => true);
    probes.set(key, job);
    return job;
  }

  // The map's own imagery, reprojected onto the tile. The only source of
  // colour this view has.
  //
  // The basemap has a picture of everywhere, which the national orthophoto does
  // not -- that was the original complaint, a Krakow tile with no photo falling
  // back to flat classification colours and reading as a grey abstraction.
  //
  // It is a FALLBACK, but NOT for the reason first given. The worry was that a
  // third-party basemap is orthorectified against its own terrain model and
  // would slide against this geometry, putting a roof off its walls. Measured
  // instead, by cross-correlating the two pictures of tile 725/724 resampled to
  // 0.98 m and shifting one against the other:
  //
  //     offset 0.0 m   r = 0.984      <- the peak, at zero
  //            1.0 m   r = 0.906
  //            4.9 m   r = 0.649
  //           19.5 m   r = 0.285
  //
  // A sharp peak exactly at no shift, so over Poland these agree to under a
  // metre -- an r of 0.984 between two supposedly independent photographs is
  // itself the hint, since Esri licenses national orthophoto and this is very
  // likely the same picture GUGiK gave us.
  //
  // What keeps GUGiK first is resolution and honesty about resampling: its
  // photo is 24 cm per pixel in the projection the heights were measured in and
  // needs no transform at all, where this is 37 cm at zoom 18 and goes through
  // a reprojection. Where the country has a photo, that one wins.
  //
  // The reprojection is per source tile and affine. A basemap tile is
  // axis-aligned in Web Mercator; this canvas is axis-aligned in PUWG92; and
  // the two are not parallel -- grid north and true north differ by up to a
  // degree in Poland, which is 8 m of skew across 500 m, so blitting the tiles
  // square would visibly shear the picture. Over one tile the mapping is affine
  // to well under a pixel, so three corners give the transform and drawImage
  // does the rest, once per tile, because the target is flat rather than a
  // perspective camera.
  //
  // `box` is the patch of the tile to cover, in the tile's own metres, and it
  // is what makes this behave like a map rather than like a photograph. Draped
  // once over the whole 500 m tile the picture has a fixed 24 cm a pixel, so
  // zooming in magnifies it and nothing new arrives -- the map beside it keeps
  // getting sharper and this did not. Covering a smaller patch at a higher
  // zoom is how a map answers that, and it is the same answer here.
  async function basemapTexture(meta, box = null) {
    if (!groundSpec?.url) return null;
    const span = meta.tileMetres;
    const b = box ?? { e0: 0, n0: 0, e1: span, n1: span };
    const { east: E0, north: N0 } = meta.origin;
    // The patch, in lat/lon, for choosing a zoom and listing the tiles.
    const sw = proj.inv(E0 + b.e0, N0 + b.n0);
    const ne = proj.inv(E0 + b.e1, N0 + b.n1);
    const bbox = { south: sw.lat, west: sw.lon, north: ne.lat, east: ne.lon };

    // 2048 across the patch. Over a whole tile that is 24 cm a pixel -- what
    // the national orthophoto was, and finer than the half-metre height grid it
    // is draped on. Over a 100 m patch it is 5 cm. Declared here rather than
    // beside the canvas it sizes, because the zoom below is chosen FROM it: it
    // was below, and `const` in a temporal dead zone threw a ReferenceError
    // that both callers swallowed, so the drape silently never happened.
    const P = 2048;

    // Deep enough to fill the output and no deeper. tiles.js's pickZoom answers
    // a different question -- the most detail that fits a budget -- and using
    // it here fetched four times the tiles for pixels the canvas cannot hold.
    const target = (b.e1 - b.e0) / P;
    const midLat = (bbox.south + bbox.north) / 2;
    let z = 14;
    while (z < 23 && mPerPx(midLat, z) > target) z++;

    // Then within reach: a budget, because this is a burst of requests at a
    // public CDN, and then the probe, because asking for detail the service
    // does not hold costs four times the tiles for an enlargement.
    while (z > 14 && tileCount(tileRange(bbox, z)) > 160) z--;
    for (let guard = 0; guard < 6 && z > 14; guard++) {
      const at = tileRange(bbox, z);
      if (await nativeAt(z, at.x0, at.y0)) break;
      z--;
    }
    const r = tileRange(bbox, z);

    const c = document.createElement('canvas');
    c.width = P;
    c.height = P;
    const ctx = c.getContext('2d');
    // PUWG92 metres to canvas pixels, over the patch. Row 0 is the NORTH edge,
    // which is the convention the surface's own UVs already use.
    const px = (e, n) => ({
      x: ((e - (E0 + b.e0)) / (b.e1 - b.e0)) * P,
      y: (((N0 + b.n1) - n) / (b.n1 - b.n0)) * P,
    });

    const jobs = [];
    for (let ty = r.y0; ty <= r.y1; ty++) {
      for (let tx = r.x0; tx <= r.x1; tx++) jobs.push({ tx, ty });
    }
    const imgs = await Promise.all(jobs.map((j) => loadTile(groundSpec.url(z, j.tx, j.ty))));

    let drawn = 0;
    for (let i = 0; i < jobs.length; i++) {
      const img = imgs[i];
      if (!img) continue;
      const b = tileBounds(z, jobs[i].tx, jobs[i].ty);
      const corner = (lat, lon) => {
        const g = proj.fwd(lat, lon);
        return px(g.east, g.north);
      };
      // The tile's top-left, top-right and bottom-left, in canvas pixels.
      const p0 = corner(b.north, b.west);
      const p1 = corner(b.north, b.east);
      const p2 = corner(b.south, b.west);
      ctx.setTransform(
        (p1.x - p0.x) / TILE_PX, (p1.y - p0.y) / TILE_PX,
        (p2.x - p0.x) / TILE_PX, (p2.y - p0.y) / TILE_PX,
        p0.x, p0.y,
      );
      // Half a source pixel of overlap, or the seams between tiles show as a
      // grid of hairlines where two affines disagree by a rounding.
      ctx.drawImage(img, -0.5, -0.5, TILE_PX + 1, TILE_PX + 1);
      drawn++;
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    if (!drawn) return null;

    const tex = new THREE.CanvasTexture(c);
    // Written straight out by our shader with no encode, so no decode on the
    // way in either.
    tex.colorSpace = THREE.NoColorSpace;
    // The patch does not tile: sampling past its edge must not wrap round to
    // the far side of the picture.
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.needsUpdate = true;
    // The rect goes with the texture, because the shader has to know which
    // part of the tile these pixels are of.
    return { tex, box: b, zoom: z, metresPerPixel: (b.e1 - b.e0) / P };
  }

  // The sky, as a vertical two-stop gradient on a 2 px-wide canvas. Cheaper
  // than a cube map and there is nothing here a cube map would add.
  function sky() {
    const c = document.createElement('canvas');
    c.width = 2;
    c.height = 256;
    const ctx = c.getContext('2d');
    const g = ctx.createLinearGradient(0, 0, 0, 256);
    g.addColorStop(0, '#22405f');
    g.addColorStop(0.62, '#7ba2c6');
    g.addColorStop(1, '#cfdce6');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 2, 256);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  // Only when something changed. render() calls this every frame, and three's
  // setSize assigns canvas.width/height even when they are the same -- which
  // reallocates and clears the drawing buffer. During a paint stroke that was
  // 238 reassignments in 2.6 s, and the 3D view blinked as you drew
  // (Cybulskiego, 2026-11-16: "as i draw the 3d view on the right blinks").
  let sized = '';
  function size() {
    const w = canvas.clientWidth || 1;
    const h = canvas.clientHeight || 1;
    const dpr = Math.min(globalThis.devicePixelRatio || 1, 2);
    const key = `${w}x${h}@${dpr}`;
    if (key === sized) return;
    sized = key;
    renderer.setPixelRatio(dpr);
    renderer.setSize(w, h, false);
    // In CSS pixels, which is the unit `linewidth` is then in.
    for (const m of fatMats) m.resolution.set(w, h);
    // And gl_PointSize is in framebuffer pixels, so the tap dots have to be
    // scaled by the ratio to stay ten CSS pixels across.
    tapSkin.size = TAP_PX * dpr;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }

  let compass = null;
  // North is -z in this view (z points south), so north-up is the camera on
  // the +z side of its target, looking along -z.
  function northUp() {
    if (!controls) return;
    const t = controls.target;
    const d = camera.position.distanceTo(t);
    const polar = controls.getPolarAngle();
    camera.position.set(t.x, t.y + d * Math.cos(polar), t.z + d * Math.sin(polar));
    controls.update();
    render();
    onViewMove();
  }

  // Turn the camera about its target by `da` radians of azimuth, keeping
  // distance and tilt. Positive turns the camera anticlockwise seen from
  // above, so the world on screen turns clockwise -- the left-arrow button.
  function turnBy(da) {
    if (!controls) return;
    const t = controls.target;
    const off = camera.position.clone().sub(t);
    off.applyAxisAngle(new THREE.Vector3(0, 1, 0), da);
    camera.position.copy(t).add(off);
    controls.update();
    render();
    onViewMove();
  }
  // Straight down (just off vertical, so azimuth survives) or 45 degrees.
  function toggleTilt() {
    if (!controls) return;
    const t = controls.target;
    const d = camera.position.distanceTo(t);
    const az = controls.getAzimuthalAngle();
    const polar = controls.getPolarAngle() < 0.2 ? Math.PI / 4 : 0.01;
    camera.position.set(
      t.x + d * Math.sin(polar) * Math.sin(az),
      t.y + d * Math.cos(polar),
      t.z + d * Math.sin(polar) * Math.cos(az),
    );
    controls.update();
    render();
    onViewMove();
  }

  function render() {
    if (!renderer || !running) return;
    size();
    if (compass && controls) {
      // OrbitControls' azimuth is atan2(x, z) of the camera about its target:
      // 0 on +z (north-up), +90 deg with the camera east of it looking west --
      // where north is on screen right, so the needle turns by +azimuth.
      compass.style.transform = `rotate(${(controls.getAzimuthalAngle() * 180) / Math.PI}deg)`;
    }
    if (cloud?.points) {
      cloud.points.material.uniforms.uScale.value =
        canvas.clientHeight / 2 / Math.tan((camera.fov * Math.PI) / 360);
    }
    renderer.render(scene, camera);
    placeLevelChips();
  }

  // Y is metres above the mission's home point, which is what every altitude in
  // this app already means. So the surface is shifted down by its own height at
  // the home point and nothing else has to be converted at all.
  function buildSurface() {
    if (!loaded || !frameOf()) return;
    const { meta, height, kind } = loaded;
    const N = meta.grid;
    const cell = meta.cellMetres;
    const { east: e0, north: n0 } = meta.origin;
    const frame = frameOf();
    const toLocal = puwgToLocal(frame, e0, n0);

    // Where the flight is, in this tile's own grid -- or, with no flight, the
    // point the view was anchored at, which the margin then grows into a
    // square of ground round it.
    const path = mission?.exported ?? mission?.waypoints
      ?? [{ lat: frame.lat0, lon: frame.lon0 }];
    let eMin = Infinity; let eMax = -Infinity; let nMin = Infinity; let nMax = -Infinity;
    for (const w of path) {
      const p = proj.fwd(w.lat, w.lon);
      if (p.east < eMin) eMin = p.east;
      if (p.east > eMax) eMax = p.east;
      if (p.north < nMin) nMin = p.north;
      if (p.north > nMax) nMax = p.north;
    }
    if (!Number.isFinite(eMin)) return;

    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    const c0 = clamp(Math.floor((eMin - MARGIN_M - e0) / cell), 0, N - 2);
    const c1 = clamp(Math.ceil((eMax + MARGIN_M - e0) / cell), c0 + 1, N - 1);
    // Row 0 is the NORTH edge of the tile, so north and row run opposite ways.
    const r0 = clamp(Math.floor((n0 + meta.tileMetres - (nMax + MARGIN_M)) / cell), 0, N - 2);
    const r1 = clamp(Math.ceil((n0 + meta.tileMetres - (nMin - MARGIN_M)) / cell), r0 + 1, N - 1);

    let step = 1;
    while (((c1 - c0) / step + 1) * ((r1 - r0) / step + 1) > MAX_VERTS) step *= 2;
    const cols = Math.floor((c1 - c0) / step) + 1;
    const rows = Math.floor((r1 - r0) / step) + 1;

    const heightAt = (row, col) => meta.base + height[row * N + col] / 100;
    // The zero everything is measured from: the ground under the home point.
    // Off the tile there is nothing to measure from, so the lowest corner of
    // the crop stands in -- wrong by a metre or two, and not silently absent.
    const datum = (path[0] && groundAt(meta, height, path[0].lat, path[0].lon))
      ?? heightAt(r0, c0);
    // A new datum lifts or sinks everything; the camera follows, for the
    // same reason it follows a moved frame (setMission).
    if (Number.isFinite(surfaceDatum) && camera && controls && Math.abs(datum - surfaceDatum) > 0.01) {
      const dy = surfaceDatum - datum;
      camera.position.y += dy;
      controls.target.y += dy;
      controls.update();
    }
    surfaceDatum = datum;

    const verts = new Float32Array(cols * rows * 3);
    const uvs = new Float32Array(cols * rows * 2);
    const colours = new Float32Array(cols * rows * 3);
    let i = 0;
    for (let r = 0; r < rows; r++) {
      const row = r0 + r * step;
      for (let c = 0; c < cols; c++) {
        const col = c0 + c * step;
        const east = e0 + (col + 0.5) * cell;
        const north = n0 + meta.tileMetres - (row + 0.5) * cell;
        const l = toLocal(east, north);
        // three.js is Y-up, and the local frame is x east / y north.
        verts[i * 3] = l.x;
        verts[i * 3 + 1] = heightAt(row, col) - datum;
        verts[i * 3 + 2] = -l.y;
        uvs[i * 2] = (col + 0.5) / N;
        uvs[i * 2 + 1] = 1 - (row + 0.5) / N;
        const k = KIND_COLOUR[kind[row * N + col]] ?? KIND_COLOUR[0];
        colours[i * 3] = k[0]; colours[i * 3 + 1] = k[1]; colours[i * 3 + 2] = k[2];
        i++;
      }
    }

    // A wall is a smear. The survey was flown looking straight down, so there
    // are no pixels for a vertical face: whatever the photo puts there is the
    // roof edge stretched down the side of the building, and a stretched roof
    // is the one thing in this picture that is not evidence. The service's
    // viewer paints those cells flat instead of dressing them up, and not
    // doing the same here is most of why ours looked worse on a street of
    // tenements -- every facade in shot was a smear being presented as ground
    // truth.
    //
    // Only a BUILDING, and only where the step is real -- the same two guards
    // the viewer's shader carries, for its reasons: a tree crown has metres of
    // variance between neighbouring half-metre cells, so the step test fires
    // all over a canopy where there is no flat face and nothing being
    // occluded; and a step between cells nothing was measured in is the
    // hole-filling showing through, which points at the wrong thing entirely.
    //
    // A smoothstep and not a yes/no, and this is the whole reason the surface
    // is drawn by a shader of ours instead of a stock three.js material. The
    // first attempt split the mesh into a photographed group and a brown group
    // and put a quad in the brown one if ANY of its corners was a wall. That
    // painted big horizontal slabs of roof and of hole-filled apron, which is
    // what made the picture worse rather than better -- measured over
    // Cybulskiego 22, tile 725/724: of 19,333 quads it marked, 40% had less
    // than the 1.75 m of vertical extent that defines a wall, and 16.7% were
    // under 0.25 m, which is flat. A per-quad material split cannot do better
    // than that, because "how much of this face is vertical" is a question
    // about a fragment and not about a quad.
    // Known walls when the footprints arrived, the step heuristic only when
    // they did not -- the same degrade-to-yesterday rule as everywhere else,
    // so a tile outside the building coverage, or a service that has not been
    // redeployed, still gets the marking it always had.
    const known = wallMask();
    const wallAt = (row, col) => {
      if (known) return known[row * N + col] ? 1 : 0;
      if (kind[row * N + col] !== KIND_BUILDING) return 0;
      const l = heightAt(row, Math.max(col - 1, 0));
      const r = heightAt(row, Math.min(col + 1, N - 1));
      const u = heightAt(Math.max(row - 1, 0), col);
      const d = heightAt(Math.min(row + 1, N - 1), col);
      // Full-resolution neighbours whatever the decimation, because the step is
      // a property of the ground and not of how coarsely we chose to draw it.
      const drop = Math.max(Math.abs(r - l), Math.abs(d - u)) * 0.5;
      // smoothstep(cut * 0.6, cut, drop), the viewer's own ramp.
      const t = Math.min(Math.max((drop - WALL_STEP_M * 0.6) / (WALL_STEP_M * 0.4), 0), 1);
      return t * t * (3 - 2 * t);
    };
    const wall = new Float32Array(cols * rows);
    const kinds = new Float32Array(cols * rows);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const row = r0 + r * step;
        const col = c0 + c * step;
        wall[r * cols + c] = wallAt(row, col);
        kinds[r * cols + c] = kind[row * N + col];
      }
    }

    const index = [];
    for (let r = 0; r < rows - 1; r++) {
      for (let c = 0; c < cols - 1; c++) {
        const a = r * cols + c;
        index.push(a, a + cols, a + 1, a + 1, a + cols, a + cols + 1);
      }
    }

    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(verts, 3));
    geom.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    geom.setAttribute('color', new THREE.BufferAttribute(colours, 3));
    geom.setAttribute('aWall', new THREE.BufferAttribute(wall, 1));
    geom.setAttribute('aKind', new THREE.BufferAttribute(kinds, 1));
    geom.setIndex(index);
    geom.computeVertexNormals();

    if (surfaceMesh) { scene.remove(surfaceMesh); surfaceMesh.geometry.dispose(); }
    surfaceMesh = new THREE.Mesh(geom, surfaceMaterial());
    scene.add(surfaceMesh);

    // Does the surface still stop short of the flight? It used to, always, at
    // the edge of the one 500 m tile -- the raster is stitched from every tile
    // the flight crosses now, so this is left to catch the two cases that can
    // still bite: the MAX_SIDE_M cap on a very large site, and a tile the
    // service could not build.
    const wantC0 = Math.floor((eMin - MARGIN_M - e0) / cell);
    const wantC1 = Math.ceil((eMax + MARGIN_M - e0) / cell);
    const wantR0 = Math.floor((n0 + meta.tileMetres - (nMax + MARGIN_M)) / cell);
    const wantR1 = Math.ceil((n0 + meta.tileMetres - (nMin - MARGIN_M)) / cell);
    loaded.clipped = wantC0 < 0 || wantR0 < 0 || wantC1 > N - 1 || wantR1 > N - 1;
    // Ground that is simply not surveyed here yet, as opposed to ground this
    // view declined to commission -- see loadFor. The first is worth saying;
    // the second is the normal state of the neighbourhood.
    loaded.missing = (meta.wanted ?? 1) - (meta.tiles?.length ?? 1) - (meta.unbuilt ?? 0);

    loaded.datum = datum;
    // The inverse of toLocal, for turning where the camera is looking back
    // into a patch of the tile -- see visibleBox.
    loaded.toTile = localToTile(frame, e0, n0);
    // The crop, so the buildings are clipped to the ground that was actually
    // drawn. Without this they arrive for the whole 500 m tile and the ones
    // past the edge of the crop hang in the sky with nothing under them.
    loaded.crop = { c0, c1, r0, r1 };
    loaded.cells = cols * rows;
    loaded.step = step;
    buildFlights();
    buildWires();
    // And what was painted: a reload restores it before there is any ground
    // to stand it on, and nothing drew it after -- painted, and invisible.
    buildPaint();
    // The datum may have moved with the surface; re-place the points on it,
    // and ask for them if this ground has not been asked about. AFTER
    // loaded.datum is set: done before it, the points were placed on the old
    // datum and sat 15 m under the surface at Kadzielnia after the first paint
    // stroke -- buried, and invisible to every camera in the heat check.
    if (cloud) buildCloud();
    applyBacking();
    loadCloud();
    heightsFromRaster();
    if (mission) reportMesh();
    // Frame the camera once, when the ground first appears. Every later
    // rebuild -- and the first paint stroke causes one, because it turns into
    // a plan with its own origin -- used to re-frame too, so you zoomed in,
    // painted, and were thrown back out to the whole site. Now the view is
    // kept, moved by however far the origin and the datum moved, so the
    // same ground stays under the cursor.
    if (!viewSet) {
      frameCamera();
      viewSet = { lat0: frame.lat0, lon0: frame.lon0, datum };
    } else keepView(frame, datum);
  }

  // Overhead lines, at the height the voltage implies, over the ground that is
  // actually under them.
  //
  // That last part is why this waits for the surface: a wire's height is
  // metres above the ground beneath it, not above the takeoff point, so every
  // vertex is lifted by the surface it crosses. Drawn flat at one altitude the
  // whole run would sink into the first hill it met.
  //
  // The register knows where they run and not how high they hang -- see
  // js/lines.js -- so this is an assumption drawn as confidently as the
  // geometry it hangs on, which is worth remembering when it looks precise.
  // The footprints, rasterised to the cells their walls pass through.
  //
  // This is what the buildings are FOR in this view, and drawing them as
  // solids was the wrong idea. They were drawn, briefly: a prism per building,
  // walls to the eaves. Almost every one was invisible, because a BDOT10k
  // footprint sits INSIDE the roof outline the raster measured -- a roof
  // overhangs and a half-metre grid smears it further out -- so the prism hid
  // inside the plateau. The ones that did show were the ones past the crop,
  // hanging in the sky. Raising them to the measured maximum only fenced each
  // roof off and hid the photograph. A second brown building on top of a good
  // photographic one is clutter whichever way it is drawn.
  //
  // What a footprint is good for is telling the surface the truth about its
  // own cliffs. The step heuristic guesses which cells are vertical faces and
  // is measurably bad at it: of the 19,333 quads it marked over tile 725/724,
  // 40% had less than the 1.75 m that defines a wall and 16.7% were flat,
  // because a parapet, a chimney and a tree beside a building all fire it. A
  // footprint edge does not guess. So this adds no geometry at all -- the same
  // one surface, told where the walls actually are.
  function wallMask() {
    const list = loaded?.buildings;
    if (!list?.length || !loaded?.meta) return null;
    const { meta } = loaded;
    const N = meta.grid;
    const cell = meta.cellMetres;
    const mask = new Uint8Array(N * N);
    const mark = (e, n) => {
      const col = Math.floor(e / cell);
      const row = Math.floor((meta.tileMetres - n) / cell);
      if (col < 0 || col >= N || row < 0 || row >= N) return;
      mask[row * N + col] = 1;
    };
    // Walked at half a cell, so no cell along a diagonal edge is stepped over.
    const STRIDE = cell / 2;
    for (const b of list) {
      const ring = b.ring;
      for (let i = 0; i < ring.length; i++) {
        const [ea, na] = ring[i];
        const [eb, nb] = ring[(i + 1) % ring.length];
        const steps = Math.max(1, Math.ceil(Math.hypot(eb - ea, nb - na) / STRIDE));
        for (let k = 0; k <= steps; k++) {
          mark(ea + ((eb - ea) * k) / steps, na + ((nb - na) * k) / steps);
        }
      }
    }
    return mask;
  }

  // The photogrammetric mesh: real walls, with the pixels the oblique cameras
  // actually saw on them. A PROTOTYPE, behind `?mesh=1`.
  //
  // One tile is 100 m of ground and 7.3 MB on the wire, ~638 MB per square
  // kilometre at source -- the heaviest thing this app can ask for -- so tiles
  // arrive ONE AT A TIME and only when asked for. Click the ground where you
  // want more; see meshClick.
  //
  // In this mode the LiDAR surface is not loaded at all. It used to be: the
  // view built the whole stitched heightfield, drew it, and then hid it the
  // moment the mesh arrived, which meant waiting through minutes of the worse
  // picture to get the better one and fetching hundreds of megabytes to throw
  // away.
  //
  // See server/src/mesh.js. Vertices arrive in PUWG92 metres from an origin the
  // request chose -- the mission's own frame origin -- so the conversion left
  // here is the affine the surface uses: PUWG92 grid north is not true north,
  // and over 100 m the convergence is about 1.7 m of sideways error.
  // Read a response body with the bytes counted as they land.
  //
  // `Content-Length` is no use for the geometry: it is served gzipped, fetch
  // decompresses it for us, and the header is the COMPRESSED length -- so a
  // progress bar against it runs to 250% and stops. The expected size comes
  // out of X-Mesh-Meta instead, which describes the buffer exactly: two counts,
  // then 20 bytes a vertex and 12 a triangle.
  async function readAll(res, total, onProgress) {
    if (!res.body?.getReader || !onProgress) return res.arrayBuffer();
    const reader = res.body.getReader();
    const chunks = [];
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      got += value.byteLength;
      onProgress(got, total);
    }
    const out = new Uint8Array(got);
    let at = 0;
    for (const c of chunks) { out.set(c, at); at += c.byteLength; }
    return out.buffer;
  }

  // `kind` separates the two failures that look the same from here and are not
  // the same news: 'none' means the index says there is no mesh over that
  // ground, ever, and 'error' means this attempt did not work -- the service
  // was busy, GUGiK timed out, the parse threw. The first retires the square;
  // the second has to leave it clickable, and did not, which is most of "it
  // doesn't always work".
  async function loadMeshTile(lat, lon, { signal, onProgress } = {}) {
    const { lat0, lon0 } = frameOf();
    if (covered(lat, lon)) return { ok: true, already: true };
    const say = (phase, got, total) => onProgress?.({ phase, got, total });
    say('ask', 0, 0);
    const res = await ask(`/v1/mesh?lat=${lat}&lon=${lon}`, { signal });
    if (!res.ok) {
      const why = await res.json().then((j) => j.error).catch(() => null);
      const none = res.status === 404;
      return { ok: false, kind: none ? 'none' : 'error', status: res.status,
               why: why ?? `the service answered ${res.status}` };
    }
    const name = (res.headers.get('X-Mesh-Tile') ?? `${lat.toFixed(5)},${lon.toFixed(5)}`);
    if (meshTiles.has(name)) return { ok: true, already: true, name };
    const meta = (() => {
      try { return JSON.parse(res.headers.get('X-Mesh-Meta') ?? 'null'); } catch { return null; }
    })();
    const expect = meta ? 8 + meta.vertices * 20 + meta.triangles * 12 : 0;
    const raw = await readAll(res, expect, (got, total) => say('mesh', got, total));

    const head = new Uint32Array(raw, 0, 2);
    const nv = head[0];
    const nt = head[1];
    let at = 8;
    const position = new Float32Array(raw.slice(at, at + nv * 12));
    at += nv * 12;
    const uv = new Float32Array(raw.slice(at, at + nv * 8));
    at += nv * 8;
    const index = new Uint32Array(raw.slice(at, at + nt * 3 * 4));

    // The offsets are from the point the pack was BUILT around, which the
    // service names in X-Mesh-Meta and which is not necessarily the point this
    // request asked about: the service caches one pack per tile, so a click
    // anywhere in a tile it has already packed gets that tile's origin back.
    // Assuming our own request point put the whole tile 40 m sideways the first
    // time two different points in one tile were clicked.
    const here = Number.isFinite(meta?.origin?.east) && Number.isFinite(meta?.origin?.north)
      ? { east: meta.origin.east, north: meta.origin.north }
      : proj.fwd(lat, lon);
    const home = proj.fwd(lat0, lon0);
    const toLocal = puwgToLocal(frameOf(), home.east, home.north);
    const datum = meshDatum(position, nv);
    const box = { eMin: Infinity, eMax: -Infinity, nMin: Infinity, nMax: -Infinity };
    for (let i = 0; i < nv; i++) {
      const e = here.east + position[i * 3];
      const n = here.north - position[i * 3 + 2];        // z is south
      if (e < box.eMin) box.eMin = e;
      if (e > box.eMax) box.eMax = e;
      if (n < box.nMin) box.nMin = n;
      if (n > box.nMax) box.nMax = n;
      const l = toLocal(e, n);
      position[i * 3] = l.x;
      position[i * 3 + 1] -= datum;                      // metres above takeoff
      position[i * 3 + 2] = -l.y;
    }

    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(position, 3));
    geom.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geom.setIndex(new THREE.BufferAttribute(index, 1));

    const tex = await ask(`/v1/mesh.jpg?lat=${lat}&lon=${lon}`, { signal })
      .then(async (r) => {
        if (!r.ok) return null;
        const total = Number(r.headers.get('Content-Length')) || 0;
        const buf = await readAll(r, total, (got, t) => say('texture', got, t));
        return new Blob([buf], { type: 'image/jpeg' });
      })
      // FLIPPED HERE, not on the texture. Texture.flipY is IGNORED for an
      // ImageBitmap -- three.js can only flip a source it uploads itself -- so
      // setting it did nothing, twice, and the mesh came up with black patches
      // where faces sampled the mirrored position of a chart. OBJ counts v from
      // the bottom and the JPEG decodes from the top; this is the only place
      // the two conventions can meet.
      .then((b) => (b ? createImageBitmap(b, { imageOrientation: 'flipY' }) : null))
      .catch(() => null);
    let map = null;
    if (tex) {
      map = new THREE.Texture(tex);
      map.colorSpace = THREE.NoColorSpace;
      // The atlas is 8192 x 4096 over 100 m -- about 2 cm of ground per pixel
      // -- and without this the ground reads as a smear at any oblique angle,
      // which is every angle you look from.
      map.anisotropy = renderer.capabilities.getMaxAnisotropy();
      map.needsUpdate = true;
    }

    const tile = new THREE.Mesh(geom, new THREE.ShaderMaterial({
      uniforms: { uMap: { value: map }, uHas: { value: map ? 1 : 0 }, ...treeCut, ...reliefU },
      side: THREE.DoubleSide,
      // The normal comes from the DERIVATIVES of the view-space position, not
      // from computeVertexNormals: a photogrammetric mesh is full of zero-area
      // triangles and one of those normalises to NaN, which poisons the shading
      // term however high its floor. A fragment always has a derivative.
      vertexShader: `
        varying vec2 vUv;
        varying vec3 vPos;
        varying vec3 vLocal;
        varying vec3 vWorld;
        void main() {
          vUv = uv;
          vLocal = position;
          vWorld = (modelMatrix * vec4(position, 1.0)).xyz;
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          vPos = mv.xyz;
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: `
        uniform sampler2D uMap;
        uniform int uHas;
        uniform sampler2D uTree;
        uniform vec4 uTreeBox;
        uniform float uTreeOn;
        varying vec2 vUv;
        varying vec3 vPos;
        varying vec3 vLocal;
        varying vec3 vWorld;
        ${LAMBERT_GLSL}
        ${RELIEF_GLSL}
        void main() {
          // A metre above the ground where the survey has a tree: the mesh's
          // melted crown, which the survey's points are drawn in place of.
          if (uTreeOn > 0.5) {
            vec2 tUv = (vLocal.xz - uTreeBox.xy) / uTreeBox.zw;
            if (tUv.x >= 0.0 && tUv.x <= 1.0 && tUv.y >= 0.0 && tUv.y <= 1.0) {
              vec4 t = texture2D(uTree, tUv);
              if (t.g > 0.5 && vLocal.y > t.r + 1.0) discard;
            }
          }
          vec3 n = normalize(cross(dFdx(vPos), dFdy(vPos)));
          vec3 base = uHas == 1 ? texture2D(uMap, vUv).rgb : vec3(0.72, 0.70, 0.66);
          if (uRelief > 0.5) {
            gl_FragColor = vec4(relief(cross(dFdx(vWorld), dFdy(vWorld))), 1.0);
            return;
          }
          gl_FragColor = vec4(base * lambert(gl_FrontFacing ? n : -n), 1.0);
        }`,
    }));
    meshGroup ??= new THREE.Group();
    if (!meshGroup.parent) scene.add(meshGroup);
    meshGroup.add(tile);
    if (!meshTiles.size) meshZero = { e: here.east, n: here.north };
    meshTiles.set(name, tile);
    meshCovers.push(box);
    meshedPoints();
    // Rebuilt here because this is where the set of tiles changes, and both
    // the wires and the flight check read it.
    buildHeights();
    return { ok: true, name, triangles: nt, bytes: raw.byteLength };
  }

  // The tiles you fetched here before, so a refresh does not put you back to
  // one square of mesh over a site you spent eight clicks covering.
  //
  // What is stored is the point that was clicked, snapped to the 100 m grid the
  // tiles come on, and nothing else: the geometry is not worth keeping in a
  // browser (77 MB open, per tile) and it does not have to be, because the
  // service keeps the zip on disk. So coming back costs the transfer and the
  // parse again -- about 7 MB and a moment a tile -- and no download from
  // GUGiK. That is the reason for the cap: twelve tiles is ~90 MB of transfer
  // on a page load, and this asks before it goes past that only in the sense
  // that it stops.
  const TILE_STORE = 'dji.meshTiles';
  const TILE_CAP = 12;
  const TILE_REACH = 700;                // metres from home, so another city's tiles stay there

  const tileKey = (lat, lon) => {
    const p = proj.fwd(lat, lon);
    return `${Math.round(p.east / PAD)},${Math.round(p.north / PAD)}`;
  };

  function readTiles() {
    try {
      const v = JSON.parse(globalThis.localStorage?.getItem(TILE_STORE) ?? '[]');
      return Array.isArray(v) ? v.filter((t) => t && Number.isFinite(t.lat) && Number.isFinite(t.lon)) : [];
    } catch { return []; }             // private window, or something else wrote the key
  }

  function rememberTile(lat, lon) {
    const key = tileKey(lat, lon);
    const kept = readTiles().filter((t) => t.key !== key);
    kept.push({ key, lat, lon });
    // Forty entries is a few kilobytes and covers every site anybody has
    // opened; the cap that matters is TILE_CAP, on what is fetched again.
    try { globalThis.localStorage?.setItem(TILE_STORE, JSON.stringify(kept.slice(-40))); } catch { /* private window */ }
  }

  // Fetched one at a time on purpose: eight parallel 7 MB requests is a way to
  // make the first tile arrive later than it has to.
  async function restoreTiles({ signal } = {}) {
    const home = proj.fwd(frameOf().lat0, frameOf().lon0);
    const near = readTiles()
      .map((t) => {
        const p = proj.fwd(t.lat, t.lon);
        return { ...t, d: Math.hypot(p.east - home.east, p.north - home.north) };
      })
      .filter((t) => t.d <= TILE_REACH && !covered(t.lat, t.lon))
      .sort((a, b) => a.d - b.d)
      .slice(0, TILE_CAP);
    let got = 0;
    for (let i = 0; i < near.length; i++) {
      onStatus(`Bringing back the mesh you fetched here before — tile ${i + 1} of ${near.length}…`);
      const r = await loadMeshTile(near[i].lat, near[i].lon, { signal }).catch(() => ({ ok: false }));
      if (r.ok && !r.already) got++;
    }
    return got;
  }

  // Half the field of view ACROSS the canvas, as a tangent.
  //
  // three.js `fov` is the VERTICAL angle, and js/app.js measures the map's span
  // east to west -- so fitting one to the other put the map's WIDTH across the
  // canvas's HEIGHT. Measured in a split view 867 x 435 px, from the tap
  // spacing in each pane: the map at 0.0934 m/px against the survey at 0.1809,
  // a factor of 1.94 -- almost exactly the panes' 2:1 aspect. That is the
  // "shift" you see comparing the two: at twice the scale, everything
  // off-centre lands somewhere else.
  const tanAcross = () => Math.tan((camera.fov * Math.PI) / 360) * (camera.aspect || 1);

  // The height of the surface a top-down view is really looking at: the
  // tallest thing tapped, which is what the map's imagery is showing the roof
  // of. Zero with nothing tapped, which is the old behaviour exactly.
  // The ground round a point, in this view's metres: the lowest survey cell
  // of nine across 30 m, because the survey is the TOP of everything and the
  // ground is what the map's scale is about. Null with no survey loaded.
  function groundNear(lat, lon) {
    if (!loaded?.meta || loaded.datum === undefined) return null;
    const dLat = 15 / 111320;
    const dLon = 15 / (111320 * Math.cos((lat * Math.PI) / 180));
    let low = Infinity;
    for (const a of [-1, 0, 1]) {
      for (const b of [-1, 0, 1]) {
        const h = groundAt(loaded.meta, loaded.height, lat + a * dLat, lon + b * dLon);
        if (h !== null && h < low) low = h;
      }
    }
    return Number.isFinite(low) ? low - loaded.datum : null;
  }

  function lookHeight() {
    const taps = mission?.points ?? [];
    return taps.length ? Math.max(0, ...taps.map((q) => q.height ?? 0)) : 0;
  }

  // Everything the mesh owns, forgotten. One function because it is five
  // things and the day one of them is missed -- the covered-ground list was,
  // once -- a site with no mesh inherits the last one's tiles and answers
  // questions about ground it is not over.
  function dropMesh() {
    for (const t of meshTiles.values()) { meshGroup?.remove(t); t.geometry.dispose(); }
    meshTiles.clear();
    meshZero = null;
    meshCovers.length = 0;
    heights = null;
    meshHazard = null;
    if (padGroup) { scene.remove(padGroup); dropFat(padGroup); padGroup = null; }
  }

  // Move ground that was loaded without a flight into the flight's own frame.
  //
  // This is the price of opening the view before there is a mission: tiles are
  // baked into whichever frame was current, and the mission arrives with its
  // own origin and its own takeoff point. Both differences are measurable, so
  // both are corrected rather than re-downloading 19 MB a tile:
  //
  //   HORIZONTALLY, the two frames are tangent planes a few hundred metres
  //   apart and PUWG92 metres are the same in both, so it is a translation.
  //   What that leaves is the difference in meridian convergence, which over
  //   the 700 m these tiles are allowed to spread is under a centimetre.
  //
  //   VERTICALLY, every height is metres above the ground at the point the
  //   tile was ASKED for, and it now has to be metres above the ground at the
  //   takeoff point -- which the shifted geometry itself can answer, being the
  //   lowest thing within ten metres of the new origin. The same rule
  //   meshDatum uses, for the same reason: a footpath beside the house is
  //   ground and the roof twelve metres away is not.
  //
  // Baked into the vertices and not into the group's position, because
  // buildHeights and buildPads both read geometry and would otherwise be a
  // frame behind.
  function rebaseMesh(from, to) {
    if (!meshTiles.size) return;
    const a = proj.fwd(from.lat0, from.lon0);
    const b = proj.fwd(to.lat0, to.lon0);
    const de = a.east - b.east;
    const dn = a.north - b.north;
    if (Math.hypot(de, dn) < 0.01) return;

    let dz = Infinity;
    for (const t of meshTiles.values()) {
      const attr = t.geometry.getAttribute('position');
      const arr = attr.array;
      for (let i = 0; i < arr.length; i += 3) {
        arr[i] += de;
        arr[i + 2] -= dn;
        const x = arr[i];
        const z = arr[i + 2];
        if (x * x + z * z <= 100 && arr[i + 1] < dz) dz = arr[i + 1];
      }
      attr.needsUpdate = true;
    }
    // Nothing within ten metres of the new home means no tile covers it, and a
    // datum guessed from ground 200 m away is worse than the one we have.
    // The mesh's zero is now the lowest vertex near the new home, and the
    // points level to wherever that is (cloudDatum) -- left on the first
    // tile's, they floated or sank by the slope between the two.
    if (Number.isFinite(dz)) meshZero = { e: b.east, n: b.north };
    if (Number.isFinite(dz) && Math.abs(dz) > 0.01) {
      for (const t of meshTiles.values()) {
        const attr = t.geometry.getAttribute('position');
        const arr = attr.array;
        for (let i = 1; i < arr.length; i += 3) arr[i] -= dz;
        attr.needsUpdate = true;
      }
    }
    for (const t of meshTiles.values()) t.geometry.computeBoundingBox();
    buildHeights();
    buildPads();
  }

  // Where the ground is under the takeoff point, from the mesh itself.
  //
  // Without the LiDAR there is nothing else to measure it against, and the mesh
  // has it: the lowest vertex within ten metres of the request point is the
  // ground the aircraft leaves from. Ten metres because a footpath beside the
  // house is ground and the roof twelve metres away is not; the lowest of a
  // small neighbourhood is the floor, not a chimney.
  function meshDatum(position, nv) {
    let lowest = Infinity;
    for (let i = 0; i < nv; i++) {
      const x = position[i * 3];
      const z = position[i * 3 + 2];
      if (x * x + z * z > 100) continue;
      if (position[i * 3 + 1] < lowest) lowest = position[i * 3 + 1];
    }
    // Nothing within ten metres -- a tile fetched for a neighbour, not for the
    // takeoff point -- so fall back to the lowest thing in it.
    if (!Number.isFinite(lowest)) {
      for (let i = 0; i < nv; i++) if (position[i * 3 + 1] < lowest) lowest = position[i * 3 + 1];
    }
    return Number.isFinite(lowest) ? lowest : 0;
  }

  // A plate on the ground where a tile is missing, because "click the ground to
  // fetch more" in a status line is not an affordance -- it was there, and it
  // was missed. A square you can see and click is.
  //
  // These also make the click exact. Ray-testing against real objects says
  // which tile you meant; an earlier version intersected an infinite plane at
  // the datum, which on a slope answers with the wrong square.
  let padGroup = null;
  const PAD = 100;                       // a mesh tile is 100 m of ground

  function buildPads() {
    if (padGroup) { scene.remove(padGroup); dropFat(padGroup); padGroup = null; }
    hoverPad = null;
    if (!meshMode || !meshTiles.size || !frameOf()) return;
    const { lat0, lon0 } = frameOf();
    const home = proj.fwd(lat0, lon0);
    const toLocal = puwgToLocal(frameOf(), home.east, home.north);
    const back = localToTile(frameOf(), home.east, home.north);

    // Where each loaded tile sits, in PUWG metres from home, snapped to the
    // 100 m grid the tiles come on.
    const cell = (e, n) => `${Math.round(e / PAD)},${Math.round(n / PAD)}`;
    const taken = new Set();
    const centres = [];
    for (const tile of meshTiles.values()) {
      tile.geometry.computeBoundingBox();
      const b = tile.geometry.boundingBox;
      const c = back((b.min.x + b.max.x) / 2, -(b.min.z + b.max.z) / 2);
      taken.add(cell(c.e, c.n));
      centres.push(c);
    }

    // Which cells the flight actually crosses. A neighbour you might want and
    // ground the aircraft flies over are not the same offer, and the second
    // one is the one worth making loudly: those are the waypoints the check
    // has to report as unjudged.
    const flown = new Set();
    for (const w of mission?.exported ?? mission?.waypoints ?? []) {
      const l = frameOf().toLocal(w.lat, w.lon);
      const q = back(l.x, l.y);
      flown.add(cell(q.e, q.n));
    }

    padGroup = new THREE.Group();
    const seen = new Set();
    for (const c of centres) {
      for (const [de, dn] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
        const e = c.e + de * PAD;
        const n = c.n + dn * PAD;
        const key = cell(e, n);
        if (taken.has(key) || seen.has(key)) continue;
        seen.add(key);
        const p = toLocal(home.east + e, home.north + n);
        const under = flown.has(key);
        // Slightly under the datum so it never fights the mesh for a pixel.
        const pad = new THREE.Mesh(
          new THREE.PlaneGeometry(PAD - 4, PAD - 4),
          new THREE.MeshBasicMaterial({
            color: 0x7ec8ff, transparent: true, opacity: under ? 0.3 : 0.12,
            side: THREE.DoubleSide, depthWrite: false,
          }),
        );
        pad.rotation.x = -Math.PI / 2;
        pad.position.set(p.x, -0.2, -p.y);
        pad.userData.at = { e, n };
        pad.userData.key = key;
        padGroup.add(pad);

        // The square fills up as the bytes land. A tile is 10.6 MB of geometry
        // and 8.8 of texture and takes seconds even from a warm cache, and
        // without this the only sign a click did anything was a line of text
        // in the corner -- so a slow fetch and a failed one looked identical.
        const bar = new THREE.Mesh(
          new THREE.PlaneGeometry(PAD - 8, PAD - 8),
          new THREE.MeshBasicMaterial({
            color: 0xffb84d, transparent: true, opacity: 0.55,
            side: THREE.DoubleSide, depthWrite: false,
          }),
        );
        bar.rotation.x = -Math.PI / 2;
        bar.position.set(p.x, -0.1, -p.y);
        bar.visible = false;
        padGroup.add(bar);
        pad.userData.bar = bar;

        const edge = new THREE.LineSegments(
          new THREE.EdgesGeometry(new THREE.PlaneGeometry(PAD - 4, PAD - 4)),
          new THREE.LineBasicMaterial({
            color: 0x9fd8ff, transparent: true, opacity: under ? 0.95 : 0.45,
          }),
        );
        edge.rotation.x = -Math.PI / 2;
        edge.position.copy(pad.position);
        padGroup.add(edge);

        // A plus in the middle, because a faint blue square is a square and a
        // plus is an invitation. It was already said in words in the status
        // line and in the finding, and neither of those is where you are
        // looking when you are orbiting a building.
        const arm = 9;
        const plus = fatSegments([
          { x: p.x - arm, y: -0.15, z: -p.y }, { x: p.x + arm, y: -0.15, z: -p.y },
          { x: p.x, y: -0.15, z: -p.y - arm }, { x: p.x, y: -0.15, z: -p.y + arm },
        ], {
          color: 0xdff0ff, linewidth: under ? 4 : 3,
          transparent: true, opacity: under ? 0.95 : 0.5,
        });
        padGroup.add(plus);
        // What the hover has to brighten, so pointing at a square lights the
        // whole square and not a third of it.
        pad.userData.mates = [edge, plus];
        pad.userData.rest = [pad.material.opacity, edge.material.opacity, plus.material.opacity];
        // A square whose fetch failed keeps saying so until it is tried again.
        if (failed.has(key)) padFailed(pad);
        // And one that is mid-flight when the pads are rebuilt keeps its bar.
        if (loading.has(key)) { loading.get(key).pad = pad; padLoading(pad, loading.get(key).frac); }
      }
    }
    scene.add(padGroup);
  }

  // Does the flight clear the mesh?
  //
  // This is the point of having real geometry: not "is it above the tallest
  // measured cell", which the raster already answered, but "does this line pass
  // through that building". Two questions, two kinds of ray.
  //
  // DOWN from each waypoint says how much air is under it -- catching a pass
  // too low over a roof, which is the common mistake.
  //
  // ALONG each leg says whether the aircraft flies INTO something between one
  // waypoint and the next. A heightfield cannot answer that at all: a wall is
  // between two of its cells, so a leg threading a gap and a leg going through
  // a facade look identical to it.
  //
  // Geometry only. What counts as too close is a clearance the user chose, and
  // that belongs to the readout in js/app.js, not here.
  //
  // Over the LiDAR too, since 2026-10-10. It ran only in mesh mode -- one
  // street in Wroclaw -- so everywhere else, which is everywhere, no leg was
  // ever checked against a tree, and a painted plan over Kielce was seen
  // flying through canopy. The raster now fills the same height grid (see
  // heightsFromRaster), and the answer is judged against the clearance you
  // set: a leg counts as a strike once it passes within `clearM` of anything,
  // up or sideways -- not only once it is inside it.
  // Where altitude 0 is, for a flight taking off at (lat, lon), in the height
  // grid's own metres: over a mesh, the mesh's zero (the ground near home,
  // meshDatum); over the LiDAR, the surface under that point. The check below
  // and a painted wall or slope (surfaceGrid's `takeoff`) both read it here --
  // the facade once measured from its own first station instead, 0.33 m off
  // this, and flew its bottom row 3.7 m from a van it was floored 4 m above
  // (Cybulskiego 22, Wroclaw, 2026-11-16).
  //
  // Against the heights given, which default to the ones up now. A grid handed
  // out (surfaceGrid) keeps ITS heights' zero: over the LiDAR that zero is the
  // ground under the current plan's first waypoint, so it moves with every
  // plan, and a copy measured from one zero with altitude 0 read off the next
  // put every station of a slope 45 m underground at Kadzielnia (2026-11-17)
  // -- the quarry rim and its pit.
  function takeoffLift(lat, lon, h = heights, src = loaded, mesh = meshMode) {
    if (mesh || !src?.meta || h?.datum === undefined) return 0;
    const own = groundAt(src.meta, src.height, lat, lon);
    return own === null ? 0 : own - h.datum;
  }

  function checkMesh(m = mission, clr = clearM) {
    if (!heights || !m) return null;
    // Resampled terrain is a picture to paint on, not the ground a flight is
    // judged against -- js/terrain.js does that on its own native grid. And it
    // is bare earth: a leg drawn "clear" of it may still be in a pine.
    if (loaded?.fromTerrain) return null;
    const path = m.exported ?? m.waypoints ?? [];
    if (!path.length) return null;
    const t0 = performance.now();
    // In the GRID's frame and datum, not the plan's. A candidate the app is
    // still deciding on has its own origin (the middle of its taps) and its
    // altitudes are above ITS first waypoint's ground; the grid was built in
    // whatever frame was current, measured from that frame's datum. Read in
    // the plan's frame, a candidate was checked against the wrong cells at
    // the wrong height, and a 5 m nadir over Kadzielnia's trees came back
    // clear and then collided "like crazy" once it was drawn.
    const frame = heights.frame ?? m.frame;
    const lift = path[0] ? takeoffLift(path[0].lat, path[0].lon) : 0;
    // Sideways clearance as a neighbourhood: the tallest cell within the
    // clearance of the point. Max-of-maxes, so it only ever errs high.
    const R = Math.max(0, Math.ceil(clr / HCELL));
    const near = (x, z) => {
      let top = null;
      for (let dz = -R; dz <= R; dz++) {
        for (let dx = -R; dx <= R; dx++) {
          if (dx * dx + dz * dz > R * R) continue;
          const g = groundUnder(x + dx * HCELL, z + dz * HCELL);
          if (g !== null && (top === null || g > top)) top = g;
        }
      }
      return top;
    };
    // A plan's altitude plus how far its own datum sits above the grid's.
    const at = (w) => {
      const l = frame.toLocal(w.lat, w.lon);
      return new THREE.Vector3(l.x, w.alt + lift, -l.y);
    };

    const legs = [];
    // Every leg's verdict, not only the bad ones: collision mode paints the
    // clear ones green, and "clear" and "never checked" are different answers.
    const verdict = new Uint8Array(path.length);
    const needs = new Array(path.length).fill(null);
    let tallest = -Infinity;      // the highest thing under any waypoint
    let lowestGap = Infinity;     // the least air under any waypoint
    let over = 0;                 // waypoints with mesh under them at all
    let hits = 0;                 // legs that fly into something

    const pts = path.map(at);
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      const g = groundUnder(p.x, p.z);
      if (g !== null) {
        over++;
        if (g > tallest) tallest = g;
        if (p.y - g < lowestGap) lowestGap = p.y - g;
      }
      if (i === 0) continue;
      // Walked in half-metre steps along the leg, comparing its height at each
      // step against the tallest thing in that square metre. Stepping rather
      // than ray-tracing is what makes this fast, and half a metre is finer
      // than the grid it reads, so no cell is stepped over.
      const a = pts[i - 1];
      const dx = p.x - a.x;
      const dy = p.y - a.y;
      const dz = p.z - a.z;
      const len = Math.hypot(dx, dz);
      const steps = Math.max(1, Math.ceil(len / (HCELL / 2)));
      let through = false;
      let anyGround = false;
      // Walked to the end, not stopped at the first strike: `need` is the
      // altitude this leg would have to fly, level, to clear everything along
      // it -- what the app's adjuster lifts a ring or a grid to, and no more.
      let top = -Infinity;
      for (let k = 0; k <= steps; k++) {
        const f = k / steps;
        const g2 = near(a.x + dx * f, a.z + dz * f);
        if (g2 === null) continue;
        anyGround = true;
        if (g2 > top) top = g2;
        if (a.y + dy * f < g2 + clr) through = true;
      }
      needs[i] = Number.isFinite(top) ? top + clr - lift : null;
      // 1 hits, 2 clear, 0 not judged -- and a leg with no mesh anywhere under
      // it is NOT clear, it is unjudged. This said `through ? 1 : 2` for one
      // afternoon and collision mode painted the whole flight green over a
      // site with a single tile fetched, which is the exact failure this
      // repo's rule about never claiming a number it does not have is about.
      verdict[i] = through ? 1 : (anyGround ? 2 : 0);
      if (through) {
        hits++;
        legs.push({ a: path[i - 1], b: path[i], grade: 'strike' });
      }
    }

    return {
      tiles: meshTiles.size,
      over,
      of: pts.length,
      tallest: Number.isFinite(tallest) ? +tallest.toFixed(1) : null,
      gap: Number.isFinite(lowestGap) ? +lowestGap.toFixed(1) : null,
      hits,
      legs,
      verdict,
      needs,
      ms: Math.round(performance.now() - t0),
      gridMs: heights?.ms ?? null,
    };
  }

  // The check, plus the legs it flagged drawn over the flight in the collision
  // colours the map and the flat view already use for a strike.
  function reportMesh() {
    const found = checkMesh();
    meshHazard = found;
    buildFlights();
    buildLevelChips();
    onMesh(found);
  }

  // The lowest each orbit ring can fly and still clear what the mesh measured.
  //
  // This is the shape of the thing worth having: tight, not high. Raising the
  // altitude lifts everything and throws away the close work; this lifts each
  // ring by exactly what that ring needs, so a ring in a courtyard clears the
  // courtyard and a ring outside it stays where it was.
  //
  // Per ring rather than per flight because that is where the problem lives.
  // The ground under a ring is the roofline it circles, and the rings differ:
  // over Cybulskiego the lowest sat at 6.3 m under 24 m of building while the
  // top one was already clear.
  //
  // One pass, deliberately. Lifting a ring makes the dome pull in, so the
  // waypoints move and the answer shifts slightly -- and the collision check
  // runs again straight after and says whether it is clear. Iterating to a
  // fixed point would be a solver where a number and a re-check will do.
  //
  // Waypoints over ground no tile covers are skipped, not assumed clear. A
  // ring only partly seen is lifted by what can be seen of it, and the readout
  // says how much was not.
  function fitRings(clearanceM) {
    if (!heights || !mission || loaded?.fromTerrain) return null;
    const rings = mission.heights?.orbit;
    if (!rings?.length) return null;
    const path = mission.exported ?? mission.waypoints ?? [];
    const frame = mission.frame;

    const needed = rings.map(() => -Infinity);
    let judged = 0;
    let skipped = 0;
    for (const w of path) {
      if (w.pass !== 'orbit') continue;
      // Which ring this waypoint belongs to: the one whose height it flies.
      let ri = -1;
      for (let i = 0; i < rings.length; i++) {
        if (Math.abs(rings[i] - w.alt) < 0.05) { ri = i; break; }
      }
      if (ri < 0) continue;
      const l = frame.toLocal(w.lat, w.lon);
      const g = groundUnder(l.x, -l.y);
      if (g === null) { skipped++; continue; }
      judged++;
      if (g + clearanceM > needed[ri]) needed[ri] = g + clearanceM;
    }
    if (!judged) return null;

    // Never lower than it flies now: this only ever lifts. A ring the mesh
    // says is already clear is left exactly where you put it.
    const to = rings.map((h, i) => (Number.isFinite(needed[i])
      ? Math.round(Math.max(h, needed[i]) * 10) / 10
      : h));
    return { rings, to, judged, skipped, changed: to.some((z, i) => z > rings[i] + 0.05) };
  }

  const sayMesh = () => onStatus(
    `Photogrammetric mesh, ${meshTiles.size} tile${meshTiles.size === 1 ? '' : 's'} `
    + 'of 100 m, 0.09 m in position. '
    + 'Click a blue square to load that ground — about 7 MB each.',
  );

  // Click bare ground to fetch the tile under it.
  //
  // One tile is 7.3 MB and covers 100 m, so they cannot all arrive at once and
  // guessing which neighbours somebody wants would fetch eight to be useful.
  // Pointing at the ground is the smallest way to say which.
  //
  // The click lands on the horizontal plane through the takeoff point rather
  // than on any geometry -- the whole point is to click where there IS no
  // geometry -- so it is a ray against y = 0, which is flat ground at the
  // datum. On a hill that is out by the slope over the distance clicked, and
  // it only has to land in the right 100 m square.
  // The brush. Raycast against the surface -- the heightfield, or the
  // photogrammetric mesh where one is loaded -- and mark every grid cell within
  // the brush of the hit. The radius follows the camera distance so the brush
  // is about the same size on screen however far out you are.
  function paintAt(ev) {
    const f = frameOf();
    if (!f || !camera) return;
    const targets = [surfaceMesh, meshGroup].filter(Boolean);
    if (!targets.length) return;
    const rect = canvas.getBoundingClientRect();
    const ray = new THREE.Raycaster();
    ray.setFromCamera(new THREE.Vector2(
      ((ev.clientX - rect.left) / rect.width) * 2 - 1,
      -((ev.clientY - rect.top) / rect.height) * 2 + 1,
    ), camera);
    const hit = ray.intersectObjects(targets, true)[0];
    if (!hit) return;
    const r = Math.min(12, Math.max(1.5, camera.position.distanceTo(hit.point) * 0.03));
    // With the points drawn, the brush selects POINTS: every one within the
    // brush of where it lands, in 3D, so a stroke across a wall takes the
    // wall's points and not the canopy above or the floor below it.
    if (cloud?.points && cloudOn) {
      if (selectPoints(hit.point, r)) render();
      return;
    }
    const g = f.toLatLon(hit.point.x, -hit.point.z);
    const c = proj.fwd(g.lat, g.lon);
    // Which way the surface faces where the brush landed, in world axes --
    // east, up, and NORTH (this view's z points south). A wall says "steep,
    // facing that way", which is what turns a painted facade into a facade
    // pass instead of an object to orbit (js/facade.js). Without it a painted
    // wall was an outline plus a height, and the plan flew rings round the
    // building and over its roof (Lagos, 2026-11-13).
    let normal = null;
    if (hit.face) {
      const nm = new THREE.Matrix3().getNormalMatrix(hit.object.matrixWorld);
      const w = hit.face.normal.clone().applyMatrix3(nm).normalize();
      normal = { e: +w.x.toFixed(3), u: +w.y.toFixed(3), n: +(-w.z).toFixed(3) };
    }
    let grew = false;
    for (let e = Math.floor((c.east - r) / PAINT_CELL); e <= Math.floor((c.east + r) / PAINT_CELL); e++) {
      for (let n = Math.floor((c.north - r) / PAINT_CELL); n <= Math.floor((c.north + r) / PAINT_CELL); n++) {
        const ce = (e + 0.5) * PAINT_CELL;
        const cn = (n + 0.5) * PAINT_CELL;
        if (Math.hypot(ce - c.east, cn - c.north) > r) continue;
        const key = `${e},${n}`;
        if (painted.has(key)) continue;
        const ll = proj.inv(ce, cn);
        painted.set(key, { lat: ll.lat, lon: ll.lon, y: hit.point.y, ...(normal ? { normal } : {}) });
        grew = true;
      }
    }
    if (grew) { buildPaint(); render(); }
  }

  // The plan waits until you have stopped painting, not just lifted the
  // button: it used to be built on every pointerup, so a pause mid-stroke or
  // the gap between two strokes drew a whole mission over what you were still
  // painting (Lagos, 2026-11-16: "let me finish the paint stroke!"). A new
  // stroke inside the pause cancels it, so a wall painted in five strokes is
  // planned once.
  const PAINT_SETTLE_MS = 900;
  let paintTimer = null;
  function endPaint() {
    if (!painting) return;
    painting = false;
    selOn.value = selView ? 1 : 0;
    clearTimeout(paintTimer);
    paintTimer = setTimeout(() => {
      paintTimer = null;
      if (cloud?.points && cloudOn) { onPaint(selectedCells()); return; }
      onPaint([...painted.values()]);
    }, PAINT_SETTLE_MS);
  }

  // A 2 m grid over the points' local x/y, as a counting sort: `order` holds
  // point indices bucket by bucket, `start` where each bucket begins. Built
  // with the positions, so a brush dab looks at a few buckets and not at the
  // whole 1.2 million.
  const BRUSH_CELL = 2;
  function indexCloud() {
    const pos = cloud.pos;
    const n = pos.length / 3;
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (let i = 0; i < n; i++) {
      const x = pos[i * 3], y = -pos[i * 3 + 2];
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
    const W = Math.floor((x1 - x0) / BRUSH_CELL) + 1;
    const H = Math.floor((y1 - y0) / BRUSH_CELL) + 1;
    const cell = new Int32Array(n);
    const start = new Int32Array(W * H + 1);
    for (let i = 0; i < n; i++) {
      const c = Math.floor((pos[i * 3] - x0) / BRUSH_CELL)
        + Math.floor((-pos[i * 3 + 2] - y0) / BRUSH_CELL) * W;
      cell[i] = c;
      start[c + 1]++;
    }
    for (let c = 0; c < W * H; c++) start[c + 1] += start[c];
    const fill = start.slice(0, W * H);
    const order = new Int32Array(n);
    for (let i = 0; i < n; i++) order[fill[cell[i]]++] = i;
    cloud.grid = { x0, y0, W, H, start, order };
  }

  function selectPoints(at, r) {
    const g = cloud.grid;
    if (!g) return false;
    const pos = cloud.pos;
    const sel = cloud.sel;
    const ax = at.x, ay = -at.z, az = at.y;
    const cx0 = Math.max(0, Math.floor((ax - r - g.x0) / BRUSH_CELL));
    const cx1 = Math.min(g.W - 1, Math.floor((ax + r - g.x0) / BRUSH_CELL));
    const cy0 = Math.max(0, Math.floor((ay - r - g.y0) / BRUSH_CELL));
    const cy1 = Math.min(g.H - 1, Math.floor((ay + r - g.y0) / BRUSH_CELL));
    const r2 = r * r;
    let grew = false;
    for (let cy = cy0; cy <= cy1; cy++) {
      for (let cx = cx0; cx <= cx1; cx++) {
        const c = cx + cy * g.W;
        for (let k = g.start[c]; k < g.start[c + 1]; k++) {
          const i = g.order[k];
          if (sel[i]) continue;
          const dx = pos[i * 3] - ax, dy = -pos[i * 3 + 2] - ay, dz = pos[i * 3 + 1] - az;
          if (dx * dx + dy * dy + dz * dz > r2) continue;
          sel[i] = 1;
          grew = true;
        }
      }
    }
    if (grew) cloud.points.geometry.getAttribute('aSel').needsUpdate = true;
    return grew;
  }

  // The selection as the {lat, lon, y} cells paintedSite takes: thinned
  // evenly to a few thousand, which is plenty for an outline and a relief --
  // and the relief is now the points' own heights, top of the wall to its
  // foot, not where a brush happened to land.
  function selectedCells() {
    const f = frameOf();
    const { pos, sel } = cloud;
    const picked = [];
    for (let i = 0; i < sel.length; i++) if (sel[i]) picked.push(i);
    const step = Math.max(1, Math.floor(picked.length / 5000));
    const out = [];
    for (let k = 0; k < picked.length; k += step) {
      const i = picked[k];
      const g = f.toLatLon(pos[i * 3], -pos[i * 3 + 2]);
      out.push({ lat: g.lat, lon: g.lon, y: pos[i * 3 + 1] });
    }
    return out;
  }

  // Drawn as dots over everything rather than draped on the surface: on a
  // wall or a crown a draped mark sinks into the geometry, and what you
  // painted is worth seeing from any angle.
  function buildPaint() {
    if (paintDots) { scene.remove(paintDots); paintDots.geometry.dispose(); paintDots = null; }
    // With the points up, the painted points are the mark; no dots on top.
    if (cloud?.points && cloudOn) return;
    const f = frameOf();
    if (!f || !painted.size || !scene) return;
    const pos = new Float32Array(painted.size * 3);
    let i = 0;
    for (const p of painted.values()) {
      const l = f.toLocal(p.lat, p.lon);
      pos[i++] = l.x; pos[i++] = p.y + 0.5; pos[i++] = -l.y;
    }
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    // A white haze over what was painted: white, the colour of "what is
    // photographed" in every view (palette.js TAP_COLOR), soft and the size
    // of a brush cell, so it reads as a patch of surface and not as dots.
    // Rimmed fixed-size dots were tried and looked exactly like the route's
    // stops. Before that they were 1.4 m pale blue at 35%, invisible from the
    // 230 m the view opens at -- "how do i see what was painted", Lagos
    // 2026-11-14.
    paintDots = new THREE.Points(geom, new THREE.PointsMaterial({
      color: asHex(TAP_COLOR), size: PAINT_CELL * 1.4, sizeAttenuation: true, map: softDot(),
      transparent: true, opacity: 0.6, depthTest: false, depthWrite: false,
    }));
    paintDots.renderOrder = 10;
    scene.add(paintDots);
  }

  // The heat layer: every sampled spot of ground and wall a photo sees,
  // coloured by how well it will reconstruct (js/views.js heatOf). A ramp from
  // deep violet through red to pale yellow -- dark is cold, light is hot, so it
  // still reads on the grey of a quarry and on the green of a canopy. Spots no
  // photo sees are not drawn at all: absence is the "not captured" colour.
  const HEAT_STOPS = HEAT_RAMP;
  function heatColour(t) {
    for (let i = 1; i < HEAT_STOPS.length; i++) {
      const [t1, c1] = HEAT_STOPS[i];
      if (t <= t1) {
        const [t0, c0] = HEAT_STOPS[i - 1];
        const k = (t - t0) / (t1 - t0);
        return c0.map((v, j) => v + (c1[j] - v) * k);
      }
    }
    return HEAT_STOPS.at(-1)[1];
  }
  let softDotTex = null;
  function softDot() {
    if (softDotTex) return softDotTex;
    const c = document.createElement('canvas');
    c.width = c.height = 64;
    const g = c.getContext('2d');
    const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
    grad.addColorStop(0, 'rgba(255,255,255,1)');
    grad.addColorStop(0.55, 'rgba(255,255,255,0.85)');
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grad;
    g.fillRect(0, 0, 64, 64);
    softDotTex = new THREE.CanvasTexture(c);
    return softDotTex;
  }
  function applyBacking() {
    const on = !!(cloud?.points && cloudOn);
    heatU.uBacking.value = on ? 1 : 0;
    if (!surfaceMesh) return;
    const m = surfaceMesh.material;
    m.polygonOffset = on;
    m.polygonOffsetFactor = on ? 2 : 0;
    m.polygonOffsetUnits = on ? 3000 : 0;
    m.needsUpdate = true;
  }

  const cloudKey = (meta) => `${meta.e},${meta.n},${meta.r},${meta.count}`;
  let pendingSel = null;
  function applyPendingSel() {
    if (!pendingSel || !cloud?.sel || !cloud.meta || pendingSel.key !== cloudKey(cloud.meta)) return;
    const { runs } = pendingSel;
    for (let k = 0; k < runs.length; k += 2) cloud.sel.fill(1, runs[k], runs[k] + runs[k + 1]);
    cloud.points?.geometry.getAttribute('aSel') && (cloud.points.geometry.getAttribute('aSel').needsUpdate = true);
    pendingSel = null;
  }

  async function loadCloud() {
    const f = frameOf();
    if (!f) return;
    // The points cover 150 m round where they were asked for. A new frame
    // origin inside that -- and the first paint stroke makes one, the plan's
    // own -- is the same ground: re-placed by buildCloud, not fetched again.
    // Keyed on the origin, the stroke threw the points away mid-paint and the
    // view sat on the dark backing for the length of a rebuild.
    const here = proj.fwd(f.lat0, f.lon0);
    if (cloud?.meta && Math.hypot(here.east - cloud.meta.e, here.north - cloud.meta.n) < 60) return;
    const key = `${f.lat0.toFixed(4)},${f.lon0.toFixed(4)}`;
    if (cloudFor === key) return;
    cloudFor = key;
    try {
      onLoading({ stage: 'Fetching detailed points…', frac: null, minor: true });
      // `v` only steps past responses cached before the service revalidated
      // them: those were sent immutable for a year (server.js, /v1/points).
      const res = await poll(`/v1/points?lat=${f.lat0}&lon=${f.lon0}&r=150&v=2`, {
        onWait: () => onLoading({ stage: 'Preparing detailed points…', minor: true, frac: null,
          // Measured cold: 10 s over Kadzielnia (two 2025 sheets), 47 s over
          // Stokowka (two older sheets of 120 and 240 MB).
          detail: 'Under a minute, the first time here.', since: Date.now() }),
      });
      const meta = JSON.parse(res.headers.get('X-Points-Meta') ?? 'null');
      const want = (meta?.count ?? 0) * 10;
      const raw = new Uint8Array(await readAll(res, want, (got) => onLoading({
        stage: 'Downloading detailed points', minor: true, frac: want ? got / want : null,
        detail: `${(got / 1048576).toFixed(1)} of ${(want / 1048576).toFixed(1)} MB`,
      })));
      onLoading(null);
      if (!meta || cloudFor !== key) return;
      cloud = { raw, meta, points: null };
      // On by default where the points have colour -- their own, or the
      // photo's (buildCloud). Grey points over a photo-draped surface were a
      // worse picture than the surface alone, so with neither they wait for
      // the button.
      cloudOn = !!meta.hasRgb || (!meshMode && !!loaded?.ortho);
      buildCloud();
      applyPendingSel();
      onCloud(true, cloudOn);
      render();
    } catch {
      // No points -- an older service, or no survey -- and the surface stays,
      // exactly as it was before this existed.
      if (cloudFor === key) cloudFor = null;
      onLoading(null);
      onCloud(false);
    }
  }

  // 0.6 m closes up a 12-per-m2 survey (Kadzielnia); a 4-per-m2 one
  // (Dominikowo, 2022) drew as a sieve at that size, so the dot grows with
  // the spacing, which goes as 1/sqrt(density).
  function dotSize(meta) {
    const d = Math.min(...(meta.sources ?? []).map((x) => parseFloat(x.density)).filter((x) => x > 0));
    return Number.isFinite(d) ? 0.6 * Math.sqrt(Math.max(1, 12 / d)) : 0.6;
  }

  // One metre cells over the points: the ground's height, and whether a tree
  // stands there -- vegetation returns and no building ones, spread a cell
  // outward (never onto a building cell), because a mesh's melted crown is
  // wider than the canopy that made it. Only over a mesh; the surface's own
  // trees are a heightfield the points already sit in.
  function treeMask(pos, kind) {
    treeCut.uTree.value?.dispose?.();
    treeCut.uTree.value = null;
    treeCut.uTreeOn.value = 0;
    if (!meshMode) return;
    const count = kind.length;
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (let i = 0; i < count; i++) {
      const x = pos[i * 3], z = pos[i * 3 + 2];
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (z < z0) z0 = z; if (z > z1) z1 = z;
    }
    if (!(x1 > x0)) return;
    const nx = Math.ceil(x1 - x0) + 1, nz = Math.ceil(z1 - z0) + 1;
    const ground = new Float32Array(nx * nz).fill(Infinity);
    const low = new Float32Array(nx * nz).fill(Infinity);
    const veg = new Uint16Array(nx * nz);
    const bld = new Uint8Array(nx * nz);
    for (let i = 0; i < count; i++) {
      const c = Math.floor(pos[i * 3] - x0) + Math.floor(pos[i * 3 + 2] - z0) * nx;
      const y = pos[i * 3 + 1];
      const k = kind[i];
      if (y < low[c]) low[c] = y;
      if (k === 2 && y < ground[c]) ground[c] = y;
      if (k >= 3 && k <= 5 && veg[c] < 65535) veg[c]++;
      if (k === 6) bld[c] = 1;
    }
    const tree = new Uint8Array(nx * nz);
    for (let c = 0; c < tree.length; c++) tree[c] = veg[c] >= 2 && !bld[c] ? 1 : 0;
    const data = new Float32Array(nx * nz * 4);
    for (let r = 0; r < nz; r++) {
      for (let q = 0; q < nx; q++) {
        const c = r * nx + q;
        let t = tree[c];
        if (!t && !bld[c]) {
          for (let dr = -1; dr <= 1 && !t; dr++) for (let dq = -1; dq <= 1 && !t; dq++) {
            const rr = r + dr, qq = q + dq;
            if (rr >= 0 && qq >= 0 && rr < nz && qq < nx && tree[rr * nx + qq]) t = 1;
          }
        }
        // Under a dense crown a cell can lack a ground return; its lowest
        // return stands in, which only ever cuts less.
        const g = Number.isFinite(ground[c]) ? ground[c] : low[c];
        data[c * 4] = Number.isFinite(g) ? g : 1e6;
        data[c * 4 + 1] = t && Number.isFinite(g) ? 1 : 0;
      }
    }
    const tex = new THREE.DataTexture(data, nx, nz, THREE.RGBAFormat, THREE.FloatType);
    tex.minFilter = tex.magFilter = THREE.NearestFilter;
    tex.needsUpdate = true;
    treeCut.uTree.value = tex;
    treeCut.uTreeBox.value.set(x0, z0, nx, nz);
    treeCut.uTreeOn.value = cloudOn ? 1 : 0;
  }

  // Which points a mesh tile covers -- the PUWG92 boxes in meshCovers.
  function meshedPoints() {
    const a = cloud?.points?.geometry.getAttribute('aMeshed');
    if (!a) return;
    const { raw, meta } = cloud;
    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    for (let i = 0; i < meta.count; i++) {
      const e = meta.e + dv.getInt16(i * 10, true) / 100;
      const n = meta.n + dv.getInt16(i * 10 + 2, true) / 100;
      a.array[i] = meshCovers.some((b) => e >= b.eMin && e <= b.eMax && n >= b.nMin && n <= b.nMax) ? 1 : 0;
    }
    a.needsUpdate = true;
  }

  // The cloud's photo is the surface's: called wherever loaded.ortho changes.
  function cloudOrtho() {
    const u = cloud?.points?.material.uniforms;
    if (!u) return;
    u.uOrtho.value = loaded?.ortho ?? null;
    u.uHasOrtho.value = loaded?.ortho ? 1 : 0;
    u.uPatch.value = patchUv();
  }

  // The height the points' zero sits at. Over the LiDAR surface that is its
  // datum. Over a mesh it is the mesh's own zero -- the lowest vertex within
  // 10 m of where its first tile was built (meshDatum) -- matched by the
  // lowest ground return within the same 10 m, rather than by trusting the
  // mesh and the survey to share a vertical reference, which nothing says.
  function cloudDatum() {
    if (!meshMode) return loaded?.datum;
    if (!meshZero || !cloud) return undefined;
    const { raw, meta } = cloud;
    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    let ground = Infinity, any = Infinity;
    for (let i = 0; i < meta.count; i++) {
      const o = i * 10;
      const dx = meta.e + dv.getInt16(o, true) / 100 - meshZero.e;
      const dy = meta.n + dv.getInt16(o + 2, true) / 100 - meshZero.n;
      if (dx * dx + dy * dy > 100) continue;
      const z = dv.getUint16(o + 4, true);
      if (z < any) any = z;
      if (raw[o + 9] === 2 && z < ground) ground = z;
    }
    const z = Number.isFinite(ground) ? ground : any;
    return Number.isFinite(z) ? meta.zBase + z / 100 : undefined;
  }

  function buildCloud() {
    const datum = cloudDatum();
    if (!cloud || !scene || datum === undefined) return;
    if (cloud.points) { scene.remove(cloud.points); cloud.points.geometry.dispose(); cloud.points = null; }
    const f = frameOf();
    if (!f) return;
    const { raw, meta } = cloud;
    const count = meta.count;
    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const toLocal = puwgToLocal(f, meta.e, meta.n);
    const pos = new Float32Array(count * 3);
    const col = new Uint8Array(count * 3);
    // Where the survey has no colour, the photo the surface is draped in
    // colours the points instead, sampled straight down: Dominikowo's only
    // sheet (2022, point format 1, 4 per m2) drew as a grey fog over the
    // picture it sat on. Per point, the tile UV the surface's own patch
    // mapping takes; the shader keeps the survey grey outside the patch.
    const span = loaded?.meta?.tileMetres;
    const { east: E0, north: N0 } = loaded?.meta?.origin ?? {};
    const puv = meta.hasRgb || meshMode || !span ? null : new Float32Array(count * 2);
    for (let i = 0; i < count; i++) {
      const o = i * 10;
      const l = toLocal(meta.e + dv.getInt16(o, true) / 100, meta.n + dv.getInt16(o + 2, true) / 100);
      pos[i * 3] = l.x;
      pos[i * 3 + 1] = meta.zBase + dv.getUint16(o + 4, true) / 100 - datum;
      pos[i * 3 + 2] = -l.y;
      if (meta.hasRgb) {
        col[i * 3] = raw[o + 6]; col[i * 3 + 1] = raw[o + 7]; col[i * 3 + 2] = raw[o + 8];
      } else {
        // No colour in the survey and none from the photo here (past the
        // tile's edge): the surface's own classification palette, not the
        // flat grey that drew Dominikowo's far side as a white band.
        const k = KIND_COLOUR[ASPRS_KIND[raw[o + 9]] ?? 0];
        col[i * 3] = k[0] * 255; col[i * 3 + 1] = k[1] * 255; col[i * 3 + 2] = k[2] * 255;
      }
      if (puv) {
        puv[i * 2] = (meta.e + dv.getInt16(o, true) / 100 - E0) / span;
        puv[i * 2 + 1] = (meta.n + dv.getInt16(o + 2, true) / 100 - N0) / span;
      }
    }
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geom.setAttribute('aColor', new THREE.BufferAttribute(col, 3, true));
    // The class, for drawing only the trees over a mesh: its buildings are
    // photographed and sharp, its trees melt into blobs -- Park Staszica --
    // and the survey's trees are the better half of each. Past the mesh's
    // edge every point is drawn (meshedPoints), or the trees there hung in
    // the sky over nothing.
    const kind = new Uint8Array(count);
    for (let i = 0; i < count; i++) kind[i] = raw[i * 10 + 9];
    geom.setAttribute('aClass', new THREE.BufferAttribute(kind, 1));
    geom.setAttribute('aMeshed', new THREE.BufferAttribute(new Uint8Array(count), 1));
    geom.setAttribute('aTileUv', new THREE.BufferAttribute(puv ?? new Float32Array(count * 2).fill(-1), 2));
    // Round, sized in metres so they close up into a surface as you come in,
    // tinted by the same heat texture the surface carries.
    // Per-point heat, -1 for none: filled by setCloudHeat from the voxels the
    // app scored. Kept across a rebuild only by the app scoring again.
    const heatAttr = new Float32Array(count).fill(-1);
    geom.setAttribute('aHeat', new THREE.BufferAttribute(heatAttr, 1));
    // The selection survives a rebuild: same points, same order.
    cloud.sel ??= new Uint8Array(count);
    geom.setAttribute('aSel', new THREE.BufferAttribute(cloud.sel, 1));
    cloud.pos = pos;
    cloud.vox = null;
    indexCloud();
    const points = new THREE.Points(geom, new THREE.ShaderMaterial({
      uniforms: {
        uSize: { value: dotSize(meta) }, uScale: { value: 600 }, uPointHeat: pointHeatOn, uSelOn: selOn,
        uOrtho: { value: null }, uHasOrtho: { value: 0 }, uPatch: { value: new THREE.Vector4(0, 0, 1, 1) },
        uTreesOnly: { value: meshMode ? 1 : 0 },
      },
      vertexShader: `
        attribute vec3 aColor;
        attribute vec2 aTileUv;
        attribute float aClass;
        attribute float aMeshed;
        uniform float uTreesOnly;
        uniform sampler2D uOrtho;
        uniform int uHasOrtho;
        uniform vec4 uPatch;
        uniform sampler2D uWide;
        uniform int uHasWide;
        attribute float aHeat;
        attribute float aSel;
        uniform float uSize, uScale;
        varying vec3 vColor;
        varying float vHeat, vSel;
        void main() {
          vColor = aColor;
          vec2 pUv = (aTileUv - uPatch.xy) / uPatch.zw;
          if (uHasOrtho == 1 && aTileUv.x >= 0.0 && pUv.x >= 0.0 && pUv.x <= 1.0 && pUv.y >= 0.0 && pUv.y <= 1.0)
            vColor = texture2D(uOrtho, pUv).rgb;
          vHeat = aHeat;
          vSel = aSel;
          // Vegetation is ASPRS 3-5; anything else is pushed off-screen.
          if (uTreesOnly > 0.5 && aMeshed > 0.5 && (aClass < 2.5 || aClass > 5.5)) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          gl_Position = projectionMatrix * mv;
          gl_PointSize = clamp(uSize * uScale / -mv.z, 2.0, 22.0);
        }`,
      // The points heat up themselves: each carries the heat of the voxel it
      // falls in (setCloudHeat). A point no photo sees keeps its own colour --
      // not highlighted is the "not captured" signal, as on the surface.
      fragmentShader: `
        uniform float uPointHeat, uSelOn;
        varying vec3 vColor;
        varying float vHeat, vSel;
        ${HEAT_RAMP_GLSL}
        void main() {
          vec2 c = gl_PointCoord - 0.5;
          float r2 = dot(c, c);
          if (r2 > 0.25) discard;
          // Each dot shaded as a small sphere lit from above: flat discs made
          // a crown of leaves read as confetti with no depth to it.
          vec3 col = vColor * (0.72 + 0.32 * sqrt(1.0 - 4.0 * r2) - 0.12 * c.y);
          // Painted points in the capture-point blue; the heat otherwise.
          if (uSelOn > 0.5) {
            if (vSel > 0.5) col = mix(col, vec3(0.42, 0.78, 1.0), 0.8);
          } else if (uPointHeat > 0.5 && vHeat > 0.0) col = mix(col, heatRamp(vHeat), 0.85);
          gl_FragColor = vec4(col, 1.0);
        }`,
    }));
    points.visible = cloudOn;
    cloud.points = points;
    cloudOrtho();
    meshedPoints();
    treeMask(pos, kind);
    scene.add(points);
    applyBacking();
  }

  // Into a texture over the samples' box, one texel per sample cell, holding
  // the hottest sample in it -- a wall's column and the ground at its foot
  // share a cell, and the better of the two is what that spot will get.
  // Linear filtering does the rest: the heat blends across the terrain, and
  // fades out softly at the edge of what is seen.
  function buildHeat(list, size = 3) {
    heatU.uHeat.value?.dispose?.();
    heatU.uHeat.value = null;
    heatU.uHeatOn.value = 0;
    const seen = (list ?? []).filter((p) => p.heat > 0);
    if (!seen.length) return;
    const xs = list.map((p) => p.x);
    const ys = list.map((p) => p.y);
    const x0 = Math.min(...xs), y0 = Math.min(...ys);
    const W = Math.round((Math.max(...xs) - x0) / size) + 1;
    const H = Math.round((Math.max(...ys) - y0) / size) + 1;
    const best = new Float32Array(W * H);
    for (const p of seen) {
      const i = Math.round((p.y - y0) / size) * W + Math.round((p.x - x0) / size);
      if (p.heat > best[i]) best[i] = p.heat;
    }
    const data = new Uint8Array(W * H * 4);
    for (let i = 0; i < W * H; i++) {
      if (!best[i]) continue;
      const c = heatColour(best[i]);
      data[i * 4] = c[0] * 255; data[i * 4 + 1] = c[1] * 255; data[i * 4 + 2] = c[2] * 255;
      data[i * 4 + 3] = 255;
    }
    const tex = new THREE.DataTexture(data, W, H, THREE.RGBAFormat);
    tex.magFilter = THREE.LinearFilter;
    tex.minFilter = THREE.LinearFilter;
    tex.needsUpdate = true;
    heatU.uHeat.value = tex;
    // Texel centres sit on the samples, so the box runs half a cell past them.
    heatU.uHeatBox.value = new THREE.Vector4(x0 - size / 2, y0 - size / 2,
      x0 + (W - 0.5) * size, y0 + (H - 0.5) * size);
    heatU.uHeatOn.value = heatOn ? 1 : 0;
  }

  let dragged = false;
  function meshDown(ev) {
    dragged = false;
    if (paintOn && ev.button === 0) {
      clearTimeout(paintTimer);
      paintTimer = null;
      painting = true;
      dragged = true;
      selOn.value = 1;
      paintAt(ev);
      return;
    }
    // A ring under the pointer takes the press; anything else is an orbit of
    // the camera, or a click on a pad, exactly as before.
    if (startRing(ev)) dragged = true;
  }
  // Which square is under the pointer, from the same ray the click uses -- so
  // what lights up is what a click would fetch.
  let hoverPad = null;
  function padUnder(ev) {
    if (!meshMode || !camera || !padGroup) return null;
    const rect = canvas.getBoundingClientRect();
    const ray = new THREE.Raycaster();
    ray.setFromCamera(new THREE.Vector2(
      ((ev.clientX - rect.left) / rect.width) * 2 - 1,
      -((ev.clientY - rect.top) / rect.height) * 2 + 1,
    ), camera);
    return ray.intersectObjects(padGroup.children, false)
      .find((h) => h.object.userData.at)?.object ?? null;
  }

  // Which squares are being fetched right now, and which have failed. Both
  // are keyed by cell rather than by pad object, because buildPads throws the
  // objects away and rebuilds them whenever a tile lands.
  const loading = new Map();     // cell key -> { pad, frac }
  const failed = new Map();      // cell key -> why

  const HALF = (100 - 8) / 2;    // the bar's own half-width, for growing it

  // The square breathes while the fetch is out.
  //
  // A byte bar alone is not enough, because the bytes are not what you are
  // waiting for. Measured against the local service: 9.38 s to the FIRST byte
  // of a cold tile -- it unzips 25 MB and parses a 68 MB OBJ before it answers
  // -- then 7.6 MB of transfer in about 7 ms, and 0.24 s to the first byte for
  // the same tile again. So a bar sits at zero for nine seconds and looks
  // exactly like a click that did nothing. The pulse says the click landed;
  // the bar says how far the transfer has got, which is the part that matters
  // over the tunnel rather than over localhost.
  let pulseTimer = null;
  function pulse() {
    if (pulseTimer) return;
    pulseTimer = setInterval(() => {
      if (!loading.size || !running) {
        clearInterval(pulseTimer);
        pulseTimer = null;
        return;
      }
      const a = 0.34 + 0.26 * Math.sin(performance.now() / 260);
      for (const { pad } of loading.values()) {
        if (pad?.userData.bar) pad.userData.bar.material.opacity = a;
      }
      render();
    }, 90);
  }

  function padLoading(pad, frac) {
    const bar = pad?.userData.bar;
    if (!bar) return;
    bar.visible = true;
    // Grows from the near edge rather than the middle, so a glance says how
    // far along it is and not just that something is happening.
    const f = Math.max(0.02, Math.min(1, frac));
    bar.scale.set(1, f, 1);
    bar.position.z = -pad.position.z * 0 + pad.position.z + HALF * (1 - f);
    bar.material.color.setHex(0xffb84d);
    pad.material.color.setHex(0xffb84d);
    pad.material.opacity = 0.22;
    pulse();
  }

  function padFailed(pad) {
    if (!pad) return;
    const bar = pad.userData.bar;
    if (bar) bar.visible = false;
    pad.material.color.setHex(0xff5d5d);
    pad.material.opacity = 0.3;
    const [edge, plus] = pad.userData.mates ?? [];
    if (edge) edge.material.color.setHex(0xff9c9c);
    if (plus) plus.material.color.setHex(0xffdada);
  }

  function litPad(pad, on) {
    if (!pad?.userData.rest) return;
    const [a, b, c] = pad.userData.rest;
    const [edge, plus] = pad.userData.mates;
    pad.material.opacity = on ? Math.min(0.5, a * 2.2) : a;
    edge.material.opacity = on ? 1 : b;
    plus.material.opacity = on ? 1 : c;
  }

  function meshMove(ev) {
    if (painting) { paintAt(ev); return; }
    if (paintOn) { canvas.style.cursor = 'crosshair'; return; }
    if (ev.buttons) { dragged = true; return; }
    // Hovering says what a press would do, because a grip you cannot see is a
    // grip nobody finds. One projection per station per move: measured 0.28 ms
    // a move over a 104-station flight in Chrome, against a 16 ms frame. The
    // drag itself is the expensive half -- a move replans, and a replan with
    // the mesh loaded measured 48-93 ms -- and that is the cost of drawing the
    // real flight while you drag rather than a preview of one.
    const grip = ringUnder(ev);
    // Said once, the first time a ring is under the pointer: a modifier nobody
    // is told about is a feature nobody has. The cursor already changes, and
    // that says "this drags" without saying which way or what shift does.
    if (grip && !toldGrip) {
      toldGrip = true;
      onStatus('That ring drags: up and down to move it, shift-drag to pull it in or out.');
    }
    // A ring wins: it is the thing you came to adjust, and a pad is 100 m wide
    // and always findable.
    const pad = grip ? null : padUnder(ev);
    if (pad !== hoverPad) {
      litPad(hoverPad, false);
      litPad(pad, true);
      hoverPad = pad;
      render();
    }
    canvas.style.cursor = grip ? (ev.shiftKey ? 'nwse-resize' : 'ns-resize') : (pad ? 'pointer' : '');
  }
  async function meshClick(ev) {
    // A drag is how you orbit, so only a press that never moved counts. The
    // native click event decides what a click IS -- an earlier version compared
    // pointerdown and pointerup coordinates by hand and silently rejected every
    // one of them, which cost an evening.
    if (dragged || !meshMode || !frameOf() || !camera || !padGroup) return;
    try {
      const rect = canvas.getBoundingClientRect();
      const ndc = new THREE.Vector2(
        ((ev.clientX - rect.left) / rect.width) * 2 - 1,
        -((ev.clientY - rect.top) / rect.height) * 2 + 1,
      );
      const ray = new THREE.Raycaster();
      ray.setFromCamera(ndc, camera);
      // Against the pads themselves, so the answer is which SQUARE you meant.
      // Intersecting an infinite plane at the datum was the earlier way and it
      // picks the wrong square on any slope.
      const hits = ray.intersectObjects(padGroup.children, false);
      const pad = hits.find((h) => h.object.userData.at);
      if (!pad) return;

      const { lat0, lon0 } = frameOf();
      const home = proj.fwd(lat0, lon0);
      const { e, n } = pad.object.userData.at;
      const key = pad.object.userData.key;
      const g = proj.inv(home.east + e, home.north + n);

      // One fetch per square. A second click started a second download of the
      // same 19 MB, and whichever finished last won -- which on a slow day is
      // how you end up with two in flight and no idea why it is taking twice
      // as long.
      if (loading.has(key)) {
        onStatus('That one is already on its way.');
        return;
      }
      failed.delete(key);
      loading.set(key, { pad: pad.object, frac: 0 });
      padLoading(pad.object, 0);
      render();

      // Painted as the bytes land, throttled: a chunk arrives every few
      // milliseconds and a frame every sixteen is plenty.
      let painted = 0;
      const mb = (b) => (b / 1_048_576).toFixed(1);
      const onProgress = ({ phase, got: bytes, total }) => {
        const entry = loading.get(key);
        if (!entry) return;
        // Two phases, and the geometry is the bigger half -- 10.6 MB against
        // 8.8 for the texture over Cybulskiego 22 -- so the bar gives it 60%.
        const share = phase === 'texture' ? 0.6 + 0.4 * (total ? bytes / total : 0)
          : phase === 'mesh' ? 0.6 * (total ? bytes / total : 0)
            : 0.01;
        entry.frac = share;
        if (performance.now() - painted < 16) return;
        painted = performance.now();
        padLoading(entry.pad, share);
        onStatus(total
          ? `Fetching that tile — ${phase === 'texture' ? 'texture' : 'geometry'} `
            + `${mb(bytes)} of ${mb(total)} MB…`
          // Before the first byte, and that is where the time goes: the service
          // unzips and parses the package before it answers at all, measured at
          // 9.4 s for a tile it has not seen and 0.2 s for one it has.
          : 'Fetching that tile — the service is unpacking it, about 10 s the first time…');
        render();
      };

      const got = await loadMeshTile(g.lat, g.lon, { onProgress })
        .catch((err) => ({ ok: false, kind: 'error', why: err.message }));
      loading.delete(key);
      if (!got.ok) {
        if (got.kind === 'none') {
          onStatus(`Nothing there — ${got.why}.`);
          // Take the plate away: there is no tile to fetch and offering it
          // again is a promise the data cannot keep.
          pad.object.userData.at = null;
          pad.object.material.color.set(0x6b7480);
          pad.object.material.opacity = 0.08;
          if (pad.object.userData.bar) pad.object.userData.bar.visible = false;
        } else {
          // This attempt failed, not the ground. The square goes red and stays
          // clickable, because a retry is usually all it needs -- it used to be
          // retired for any failure at all, which is most of "fetching doesn't
          // always work": one bad response and the offer was gone.
          failed.set(key, got.why);
          padFailed(pad.object);
          onStatus(`That tile would not load — ${got.why}. Click it again to retry.`);
        }
        render();
        return;
      }
      // Remembered only once it is known to exist, so a click on ground with
      // no mesh is not something a refresh tries again.
      rememberTile(g.lat, g.lon);
      buildPads();
      // A wire vertex over ground that was not loaded is dropped, so new ground
      // means the run can reach further than it did.
      buildWires();
      // And new ground can hold a conflict the flight did not know about.
      reportMesh();
      render();
      sayMesh();
    } catch (err) {
      onStatus(`That tile would not load — ${err.message}`);
    }
  }

  // The tallest thing in each square metre of the mesh.
  //
  // Everything that asks the mesh a question -- how high is the ground under
  // this wire, does this leg clear that roof -- was asking it with a raycast,
  // and three.js tests every triangle because nothing here builds a bounding
  // hierarchy. Measured: the flight check took **20.5 seconds** for 223 rays
  // against 417k triangles. So the questions are answered off a grid built once
  // per set of tiles instead, which is one pass over the triangles.
  //
  // The MAXIMUM in each cell, which makes every answer conservative: a leg is
  // flagged against the tallest thing in the metre it crosses, so the error is
  // always towards saying something is in the way. That is the direction this
  // app is allowed to be wrong in.
  //
  // It does cost the one thing true 3D gave us -- you cannot fly under an arch
  // in a max-height grid -- and that is the trade, taken deliberately. The
  // walls still do the work that matters: a cell holding a facade is as tall as
  // its roof, so a leg at six metres crossing it is caught, which is exactly
  // what a heightfield could never see.
  let heights = null;                      // { x0, z0, nx, nz, cell, max: Float32Array }
  const HCELL = 1;

  function buildHeights() {
    heights = null;
    if (!meshGroup?.children.length) return;
    const t0 = performance.now();
    const box = new THREE.Box3();
    for (const t of meshGroup.children) {
      t.geometry.computeBoundingBox();
      box.union(t.geometry.boundingBox);
    }
    const x0 = Math.floor(box.min.x) - 1;
    const z0 = Math.floor(box.min.z) - 1;
    const nx = Math.ceil(box.max.x - x0) + 2;
    const nz = Math.ceil(box.max.z - z0) + 2;
    const max = new Float32Array(nx * nz).fill(-Infinity);

    for (const t of meshGroup.children) {
      const pos = t.geometry.getAttribute('position').array;
      const idx = t.geometry.getIndex().array;
      for (let i = 0; i < idx.length; i += 3) {
        // One triangle: write its highest corner into every cell its footprint
        // touches. Corner rather than interpolated, again because high is safe.
        let xa = Infinity; let xb = -Infinity; let za = Infinity; let zb = -Infinity; let top = -Infinity;
        for (let k = 0; k < 3; k++) {
          const o = idx[i + k] * 3;
          const x = pos[o];
          const y = pos[o + 1];
          const z = pos[o + 2];
          if (x < xa) xa = x;
          if (x > xb) xb = x;
          if (z < za) za = z;
          if (z > zb) zb = z;
          if (y > top) top = y;
        }
        const ca = Math.max(Math.floor(xa - x0), 0);
        const cb = Math.min(Math.ceil(xb - x0), nx - 1);
        const ra = Math.max(Math.floor(za - z0), 0);
        const rb = Math.min(Math.ceil(zb - z0), nz - 1);
        for (let r = ra; r <= rb; r++) {
          for (let c = ca; c <= cb; c++) {
            const at = r * nx + c;
            if (top > max[at]) max[at] = top;
          }
        }
      }
    }
    heightsVersion++;
    heights = { x0, z0, nx, nz, cell: HCELL, max, ms: Math.round(performance.now() - t0),
      frame: frameOf(), datum: 0 };
  }

  // The same grid from the LiDAR raster, for everywhere there is no mesh. The
  // raster is already the top of everything per half-metre cell, so each
  // metre cell takes the tallest of the cells that fall in it -- the same
  // conservative direction as the mesh version.
  function heightsFromRaster() {
    heights = null;
    if (meshMode || !loaded?.meta || loaded.datum === undefined || !frameOf()) return;
    const t0 = performance.now();
    const { meta, height } = loaded;
    const N = meta.grid;
    const cell = meta.cellMetres;
    const { c0, c1, r0, r1 } = loaded.crop;
    const toLocal = puwgToLocal(frameOf(), meta.origin.east, meta.origin.north);
    // puwgToLocal takes absolute PUWG92 metres; row 0 is the north edge.
    const at = (c, r) => toLocal(meta.origin.east + c * cell, meta.origin.north + meta.tileMetres - r * cell);
    const corners = [[c0, r0], [c1, r0], [c0, r1], [c1, r1]].map(([c, r]) => at(c, r));
    const x0 = Math.floor(Math.min(...corners.map((p) => p.x))) - 1;
    const z0 = Math.floor(Math.min(...corners.map((p) => -p.y))) - 1;
    const nx = Math.ceil(Math.max(...corners.map((p) => p.x)) - x0) + 2;
    const nz = Math.ceil(Math.max(...corners.map((p) => -p.y)) - z0) + 2;
    const max = new Float32Array(nx * nz).fill(-Infinity);
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        const l = at(c + 0.5, r + 0.5);
        const i = Math.floor(-l.y - z0) * nx + Math.floor(l.x - x0);
        const v = meta.base + height[r * N + c] / 100 - loaded.datum;
        if (v > max[i]) max[i] = v;
      }
    }
    heightsVersion++;
    heights = { x0, z0, nx, nz, cell: HCELL, max, ms: Math.round(performance.now() - t0),
      frame: frameOf(), datum: loaded.datum };
  }

  // The tallest thing under a point, or null where no tile has been fetched.
  // The caller drops the point rather than guessing, the same rule drapeWire
  // uses off the edge of a tile: a wire drawn at an invented height is worse
  // than a wire that stops.
  const groundUnder = (x, z) => {
    if (!heights) return null;
    const c = Math.floor(x - heights.x0);
    const r = Math.floor(z - heights.z0);
    if (c < 0 || c >= heights.nx || r < 0 || r >= heights.nz) return null;
    const v = heights.max[r * heights.nx + c];
    return Number.isFinite(v) ? v : null;
  };

  // Every height the flight uses, as a chip you can drag.
  //
  // This is the flat view's own gesture brought here, deliberately unchanged:
  // the same chips down the left edge, the same grip, the same drag. The flat
  // view had it and the mesh view -- the one that can actually tell you a ring
  // is inside a building -- had nothing, so adjusting meant one view and
  // checking meant the other.
  //
  // HTML over the canvas rather than geometry in it. A ring is a thin thing to
  // hit and it can be behind a building; a chip is always reachable, always
  // legible, and the browser does the hit-testing. `mission.levels` already
  // tags every height with the knob that owns it -- altitude, orbit or transect
  // -- which is what makes a drag land back on the right one.
  function buildLevelChips() {
    for (const c of chips) c.el.remove();
    chips.length = 0;
    if (!chipBox || !mission) return;
    const levels = mission.levels ?? [];
    if (!levels.length) return;

    // Owners grouped by height: several passes can share one, and dragging it
    // must move all of them or the flight would tear apart.
    const byZ = new Map();
    for (const lv of levels) {
      const key = Math.round(lv.z * 10) / 10;
      if (!byZ.has(key)) byZ.set(key, []);
      byZ.get(key).push(lv);
    }
    // What flies at each height, so a chip says what it is and not just a
    // number.
    const passesAt = new Map();
    for (const w of mission.exported ?? mission.waypoints ?? []) {
      const key = Math.round(w.alt * 10) / 10;
      if (!passesAt.has(key)) passesAt.set(key, new Set());
      passesAt.get(key).add(w.pass);
    }

    for (const [z, handles] of [...byZ].sort((a, b) => b[0] - a[0])) {
      const el = document.createElement('div');
      el.className = 'levelchip';
      const near = [...passesAt.keys()].reduce((best, k) => (Math.abs(k - z) < Math.abs(best - z) ? k : best), z);
      const what = [...(passesAt.get(near) ?? [])].join(' + ') || handles[0].kind;
      el.innerHTML = `<b></b><span></span>`;
      el.querySelector('b').textContent = `${z < 10 ? z.toFixed(1) : z.toFixed(0)} m`;
      el.querySelector('span').textContent = what;
      chipBox.append(el);
      const chip = { el, z, handles };
      chips.push(chip);
      el.addEventListener('pointerdown', (ev) => startChip(ev, chip));
    }
    placeLevelChips();
  }

  // Chips follow their height as you orbit, so the one you want is the one
  // beside the ring it moves.
  function placeLevelChips() {
    if (!chipBox || !camera || !controls) return;
    const h = canvas.clientHeight || 1;
    const want = [];
    for (const c of chips) {
      const p = new THREE.Vector3(controls.target.x, c.z, controls.target.z).project(camera);
      const y = ((1 - p.y) / 2) * h;
      c.el.hidden = p.z > 1;
      want.push({ c, y });
    }

    // Pushed apart, because zoomed out the levels project within a couple of
    // pixels of each other and three chips became one illegible pile. Sorted
    // by height and separated downwards, so the order still reads as the order
    // they fly at even where the spacing no longer matches the metres.
    const GAP = 25;
    want.sort((a, b) => a.y - b.y);
    for (let i = 1; i < want.length; i++) {
      if (want[i].y - want[i - 1].y < GAP) want[i].y = want[i - 1].y + GAP;
    }
    // And if that pushed the stack off the bottom, slide the whole thing back
    // up rather than letting the last ones fall out of the view.
    const overflow = want.length ? want[want.length - 1].y - (h - 16) : 0;
    if (overflow > 0) for (const w of want) w.y -= overflow;

    for (const w of want) {
      w.c.el.style.top = `${Math.max(4, w.y - 11)}px`;
    }
  }

  let chipDrag = null;
  function startChip(ev, chip) {
    ev.stopPropagation();          // not an orbit, and not a pad click
    ev.preventDefault();
    // Metres per pixel at this height, measured rather than assumed: it depends
    // on the camera distance and the projection, and it changes as you zoom.
    const at = (z) => {
      const p = new THREE.Vector3(controls.target.x, z, controls.target.z).project(camera);
      return ((1 - p.y) / 2) * (canvas.clientHeight || 1);
    };
    const per = at(chip.z) - at(chip.z + 1);
    chipDrag = { chip, y: ev.clientY, z0: chip.z, per: Math.abs(per) > 0.2 ? per : 4 };
    chip.el.classList.add('dragging');
    chip.el.setPointerCapture?.(ev.pointerId);
  }
  function moveChip(ev) {
    if (!chipDrag) return;
    const { chip, y, z0, per } = chipDrag;
    // Up on screen is up in the air, which is why this subtracts.
    const z = Math.round(Math.max(1, Math.min(500, z0 + (y - ev.clientY) / per)) * 10) / 10;
    if (z === chip.z) return;
    chip.z = z;
    chip.el.querySelector('b').textContent = `${z < 10 ? z.toFixed(1) : z.toFixed(0)} m`;
    onLevel(chip.handles, z);
  }
  function endChip() {
    if (!chipDrag) return;
    chipDrag.chip.el.classList.remove('dragging');
    chipDrag = null;
    onLevelDone();
  }

  // Dragging the RING, not only its chip.
  //
  // The chips came first and they are still the reliable grip -- always
  // reachable, never behind a building. But the thing you are looking at when
  // you decide a ring is too low is the ring, and reaching for a label at the
  // side of the screen to move it is a translation you have to do in your head.
  // So the ring itself takes the drag: up and down moves it, shift pulls it in.
  //
  // Picked in SCREEN space against the projected stations rather than by
  // raycasting the lines. Two reasons: a THREE.Line is a one-pixel thing that a
  // ray misses at any sane threshold, and the stations are already the handles
  // -- 14 px of slack round a station is a grab, and everything else is an
  // orbit of the camera as before.
  const GRAB_PX = 14;
  let ringDrag = null;
  let toldGrip = false;

  // Where a waypoint lands on screen, in client coordinates, or null behind
  // the camera.
  function onScreen(w, rect) {
    const l = mission.frame.toLocal(w.lat, w.lon);
    const v = new THREE.Vector3(l.x, w.alt, -l.y).project(camera);
    if (v.z > 1) return null;
    return {
      x: rect.left + ((v.x + 1) / 2) * rect.width,
      y: rect.top + ((1 - v.y) / 2) * rect.height,
    };
  }

  // What is under the pointer: the nearest station within GRAB_PX, the chip
  // whose height owns it, and -- for an orbit -- the contiguous run of
  // same-height stations that make up that one dome.
  //
  // The run is how the centre and the radius are found without the planner
  // telling us either: a dome's ring is emitted as consecutive waypoints, so
  // walking outwards from the grabbed station while the pass and the height
  // hold gives exactly that ring and not the dome next to it.
  function ringUnder(ev) {
    if (!camera || !mission || !chips.length) return null;
    const path = mission.exported ?? mission.waypoints ?? [];
    if (!path.length) return null;
    const rect = canvas.getBoundingClientRect();
    let best = null;
    for (let i = 0; i < path.length; i++) {
      if (path[i].transit) continue;         // the climb between domes is not a ring
      const p = onScreen(path[i], rect);
      if (!p) continue;
      const d = Math.hypot(p.x - ev.clientX, p.y - ev.clientY);
      if (d > GRAB_PX || (best && d >= best.d)) continue;
      best = { d, i };
    }
    if (!best) return null;

    const w = path[best.i];
    // Which knob owns that height. Chips are already grouped by height and
    // carry the handles `mission.levels` tagged, so this is the same answer a
    // chip drag gets -- which is the point: two grips, one edit.
    let chip = null;
    for (const c of chips) {
      if (!chip || Math.abs(c.z - w.alt) < Math.abs(chip.z - w.alt)) chip = c;
    }
    if (!chip || Math.abs(chip.z - w.alt) > 1.5) return null;

    let a = best.i;
    let b = best.i;
    const same = (q) => q && q.pass === w.pass && !q.transit && Math.abs(q.alt - w.alt) < 0.05;
    while (same(path[a - 1])) a--;
    while (same(path[b + 1])) b++;
    return { chip, pass: w.pass, ring: path.slice(a, b + 1) };
  }

  function startRing(ev) {
    const hit = ringUnder(ev);
    if (!hit) return false;
    const rect = canvas.getBoundingClientRect();
    // Metres per pixel vertically at this height, measured the same way a chip
    // drag measures it, because it changes with every zoom.
    const at = (z) => {
      const p = new THREE.Vector3(controls.target.x, z, controls.target.z).project(camera);
      return ((1 - p.y) / 2) * (canvas.clientHeight || 1);
    };
    const per = at(hit.chip.z) - at(hit.chip.z + 1);

    // And the same thing for the radius, in the plane rather than in height:
    // the ring's own stations give both the metres (their mean distance from
    // their centre) and the pixels (theirs, projected), so the scale comes out
    // of the picture on screen instead of a guess about the projection.
    let cx = 0;
    let cy = 0;
    for (const q of hit.ring) {
      const l = mission.frame.toLocal(q.lat, q.lon);
      cx += l.x / hit.ring.length;
      cy += l.y / hit.ring.length;
    }
    const centre = mission.frame.toLatLon(cx, cy);
    const cs = onScreen({ ...centre, alt: hit.chip.z }, rect);
    let rM = 0;
    let rPx = 0;
    let seen = 0;
    for (const q of hit.ring) {
      const l = mission.frame.toLocal(q.lat, q.lon);
      rM += Math.hypot(l.x - cx, l.y - cy);
      const p = cs && onScreen(q, rect);
      if (p) { rPx += Math.hypot(p.x - cs.x, p.y - cs.y); seen++; }
    }
    rM /= hit.ring.length;
    rPx = seen ? rPx / seen : 0;

    ringDrag = {
      ...hit,
      y: ev.clientY,
      z0: hit.chip.z,
      per: Math.abs(per) > 0.2 ? per : 4,
      centre: cs,
      d0: cs ? Math.hypot(ev.clientX - cs.x, ev.clientY - cs.y) : 0,
      // Metres of ground per pixel across the ring. Falls back to the vertical
      // scale -- the same order of magnitude at any camera angle -- rather than
      // to a constant, which would make one drag jump and the next crawl.
      perR: rPx > 8 ? rM / rPx : 1 / Math.max(0.2, Math.abs(per)),
      // Which of the two edits this drag IS, decided at the press and not
      // re-decided per move: letting go of shift halfway would otherwise apply
      // the vertical travel you had already made as a height change.
      mode: ev.shiftKey ? 'radius' : 'height',
      base: mission.params?.orbitStandoff ?? 0,
      rM,
      told: false,
    };
    // The camera does not also orbit. OrbitControls checks `enabled` at the top
    // of its own pointermove, so clearing it here is enough even though its
    // pointerdown has already been and gone.
    controls.enabled = false;
    // A synthesised pointerdown carries an id no pointer ever had, and capture
    // throws NotFoundError on it -- which is how this is driven from a browser
    // test, so the drag must survive it.
    try { canvas.setPointerCapture(ev.pointerId); } catch { /* not a real pointer */ }
    canvas.style.cursor = ev.shiftKey ? 'nwse-resize' : 'ns-resize';
    return true;
  }

  function moveRing(ev) {
    if (!ringDrag) return;
    const { chip, pass, centre, d0, perR, base, rM, mode } = ringDrag;
    if (mode === 'radius') {
      // Only the domes have a radius this can write to: it comes from framing
      // the subject's height, and the grids and the transects are not framing
      // anything. Say so once rather than moving something else.
      if (pass !== 'orbit') {
        if (!ringDrag.told) { ringDrag.told = true; onStatus('Only the orbit rings have a radius — drag up or down instead.'); }
        return;
      }
      if (!centre) return;
      const d = Math.hypot(ev.clientX - centre.x, ev.clientY - centre.y);
      // Away from the middle is wider, and the standoff is measured the same
      // way round, so this is a plain difference.
      const want = base + (d - d0) * perR;
      onStatus(`Ring radius ${Math.max(0, rM + (want - base)).toFixed(0)} m`);
      onRadius(want);
      return;
    }
    const z = Math.round(Math.max(1, Math.min(500, ringDrag.z0 + (ringDrag.y - ev.clientY) / ringDrag.per)) * 10) / 10;
    if (z === chip.z) return;
    chip.z = z;
    onLevel(chip.handles, z);
  }

  function endRing() {
    if (!ringDrag) return;
    ringDrag = null;
    if (controls) controls.enabled = true;
    canvas.style.cursor = '';
    onLevelDone();
  }

  function buildWires() {
    if (!scene) return;
    if (wireGroup) { scene.remove(wireGroup); wireGroup = null; }
    if (!wirePaths.length || !frameOf()) return;
    if (!meshMode && (!loaded?.meta || loaded.datum === undefined)) return;
    const frame = frameOf();
    wireGroup = new THREE.Group();
    for (const w of wirePaths) {
      const pts = (meshMode
        ? w.path.flatMap((q) => {
          const l = frame.toLocal(q.lat, q.lon);
          const g = groundUnder(l.x, -l.y);
          return g === null ? [] : [{ x: l.x, y: g + w.height, z: -l.y }];
        })
        : drapeWire(loaded.meta, loaded.height, frame, loaded.datum, w))
        .map((p) => new THREE.Vector3(p.x, p.y, p.z));
      if (pts.length < 2) continue;
      const g = new THREE.BufferGeometry().setFromPoints(pts);
      wireGroup.add(new THREE.Line(g, new THREE.LineBasicMaterial({
        color: WIRE_COLOUR[w.kind] ?? 0xff9c3d,
      })));
    }
    scene.add(wireGroup);
  }

  // Every wide line alive in the scene, so size() can keep their resolution
  // current: a LineMaterial whose resolution is stale draws at the wrong width,
  // and this view is resized by a drag of the splitter rather than by anything
  // that fires a load event.
  const fatMats = new Set();

  function fatMaterial(opts) {
    const m = new LineMaterial(opts);
    m.resolution.set(canvas.clientWidth || 1, canvas.clientHeight || 1);
    fatMats.add(m);
    return m;
  }

  const xyz = (pts) => {
    const a = new Float32Array(pts.length * 3);
    pts.forEach((p, i) => { a[i * 3] = p.x; a[i * 3 + 1] = p.y; a[i * 3 + 2] = p.z; });
    return a;
  };

  // One polyline, and one pile of independent segments. Same material either
  // way; the geometries differ because a run of waypoints shares its corners
  // and a set of flagged legs does not.
  function fatLine(pts, opts) {
    const g = new LineGeometry();
    g.setPositions(xyz(pts));
    return new Line2(g, fatMaterial(opts));
  }
  function fatSegments(pts, opts) {
    const g = new LineSegmentsGeometry();
    g.setPositions(xyz(pts));
    return new LineSegments2(g, fatMaterial(opts));
  }

  // Materials outlive the group that used them unless something says otherwise,
  // and buildMission runs on every replan -- which is every slider tick.
  function dropFat(group) {
    group?.traverse((o) => {
      if (!(o.material instanceof LineMaterial)) return;
      fatMats.delete(o.material);
      o.material.dispose();
    });
  }

  // The taps themselves, as dots of a FIXED SIZE ON SCREEN.
  //
  // They were 2 m spheres, and a sphere is the wrong object: the marker sits at
  // the height you said the thing is, the mesh draws the roof it is standing
  // on, and the two agree to about 30 cm -- measured over Cybulskiego, the
  // mesh roof is 22.7 m above its own datum where the taps say 23 -- so a ball
  // with a 2 m radius is half buried in the roof and half floating over it.
  // Unlit, that reads as a disc pasted at the wrong place rather than a marker
  // on a surface. A point sprite has no size in the world at all: it is ten
  // pixels wherever the camera is, which is what the circle on the map is too.
  //
  // gl_PointSize is in FRAMEBUFFER pixels, so the size is set from the device
  // pixel ratio in size() rather than here.
  const TAP_PX = 10;
  const STOP_PX = 7;
  const tapSkin = new THREE.PointsMaterial({
    color: asHex(TAP_COLOR),
    size: TAP_PX,
    sizeAttenuation: false,
    map: dotTexture(),
    transparent: true,
    // Cut the square corners of the sprite rather than blending them, so a dot
    // is a dot and one behind a wall is still hidden by the wall.
    alphaTest: 0.5,
  });
  // The same sprite for the route's stops, tinted by the material's colour.
  const dotSprite = tapSkin.map;

  // A filled circle, for the sprite above. Drawn rather than fetched: an
  // 32-pixel PNG is not worth a request, and this view already builds
  // its sky the same way.
  function dotTexture() {
    const c = document.createElement('canvas');
    c.width = 32;
    c.height = 32;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.beginPath();
    ctx.arc(16, 16, 13, 0, Math.PI * 2);
    ctx.fill();
    // A dark ring, because a ten-pixel dot has to read on a white roof and in
    // the shadow beside it, and the same blue does neither on its own. The map
    // gets this for free from its own circle border.
    ctx.strokeStyle = 'rgba(8,12,18,0.85)';
    ctx.lineWidth = 3;
    ctx.stroke();
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  // The flight on the sliders and the capture around it, always together: they
  // are one picture, and a rebuild that did half of it left the survey showing
  // a plan with no capture or a capture with no plan.
  function buildFlights() {
    buildMission();
    buildCapture();
  }

  // Drawn in whatever frame this view is standing in -- the live mission's, or
  // the anchor's when there is no mission at all. Thin and faded under the live
  // flight, and the pass colours are the same table the other two views use.
  function buildCapture() {
    if (!scene) return;
    if (captureGroup) { scene.remove(captureGroup); dropFat(captureGroup); captureGroup = null; }
    const frame = frameOf();
    if (!frame || !capture.length) return;
    captureGroup = new THREE.Group();
    for (const c of capture) {
      if (!c.mission || c.mission === mission) continue;
      const path = c.mission.exported ?? c.mission.waypoints ?? [];
      const at = (w) => {
        const l = frame.toLocal(w.lat, w.lon);
        return new THREE.Vector3(l.x, w.alt, -l.y);
      };
      let run = [];
      let runPass = path[0]?.pass;
      const flush = () => {
        if (run.length > 1) {
          captureGroup.add(fatLine(run, {
            color: asHex(PASS_COLOR[runPass] ?? PASS_FALLBACK),
            linewidth: 1.6, transparent: true, opacity: mission ? 0.45 : 0.85,
          }));
        }
        run = run.length ? [run[run.length - 1]] : [];
      };
      for (const w of path) { if (w.pass !== runPass) { flush(); runPass = w.pass; } run.push(at(w)); }
      flush();
    }
    scene.add(captureGroup);
  }

  function buildMission() {
    if (!scene || !mission) return;
    if (missionGroup) { scene.remove(missionGroup); dropFat(missionGroup); }
    missionGroup = new THREE.Group();
    const frame = mission.frame;
    const path = mission.exported ?? mission.waypoints ?? [];
    const at = (w) => {
      const l = frame.toLocal(w.lat, w.lon);
      return new THREE.Vector3(l.x, w.alt, -l.y);
    };

    // What you tapped, in the blue the map draws its circles in.
    //
    // This view drew everything EXCEPT that: the flight, the ground, the
    // squares, the wires -- all of them derived from the taps, and the taps
    // themselves invisible. So a ball sits at the tapped height, which is the
    // top of the thing, on a stem down to the ground: the ball says where you
    // pointed and the stem says how tall you said it was. Unlit on purpose --
    // it is a marker, and a marker that takes the scene's light reads as an
    // object standing there.
    // Not for a painted area: its "taps" are the edge of the brush stroke, and
    // as balls on stalks along the roof they read as waypoints hanging over
    // it (Lagos, 2026-11-14). What was painted is on the surface already.
    const taps = painted.size ? [] : (mission.points ?? []);
    if (taps.length) {
      const heads = taps.map((q) => new THREE.Vector3(q.x, Math.max(q.height ?? 0, 0), -q.y));
      missionGroup.add(new THREE.Points(
        new THREE.BufferGeometry().setFromPoints(heads), tapSkin,
      ));
      // A stem to the ground under each, so a dot at 23 m is a dot on top of
      // something rather than a dot hanging in the air. Where the thing is
      // solid the stem is inside it and the mesh hides it, which is correct.
      const stems = [];
      for (const q of taps) {
        if ((q.height ?? 0) < 1) continue;
        stems.push({ x: q.x, y: 0, z: -q.y }, { x: q.x, y: q.height, z: -q.y });
      }
      if (stems.length) {
        missionGroup.add(fatSegments(stems, {
          color: asHex(TAP_COLOR), linewidth: 2, transparent: true, opacity: 0.55,
        }));
      }
    }

    // Collision mode: forget which pass a leg belongs to and say only whether
    // it can be flown. Green clear, red into something, grey never checked --
    // because the question is no longer "what is this pass" but "which of
    // these do I have to move", and a red ring answers it at a glance.
    //
    // Two buffers rather than a line per leg: a hundred and eleven draw calls
    // to say one thing is a hundred and ten too many.
    // Its own answer where it measured the ground; the app's (the terrain
    // model's strikes, js/terrain.js) where it did not -- a ground it may not
    // judge is not a reason to paint the flight as if nobody had.
    const judged = meshHazard?.verdict
      ?? (outsideVerdict?.length === path.length ? outsideVerdict : null);
    if (collisionMode && judged) {
      const parts = { 1: [], 2: [], 0: [] };
      for (let i = 1; i < path.length; i++) {
        parts[judged[i] ?? 0].push(at(path[i - 1]), at(path[i]));
      }
      for (const [state, name, width] of [[2, 'clear', 3], [0, 'none', 2.5], [1, 'hit', 5]]) {
        if (!parts[state].length) continue;
        missionGroup.add(fatSegments(parts[state], {
          color: asHex(VERDICT_COLOR[name]),
          linewidth: width,
          // The red is drawn last and never hidden by the ground, because a
          // leg inside a building is BEHIND the wall it is inside.
          depthTest: state !== 1,
          transparent: state === 0,
          opacity: state === 0 ? 0.5 : 1,
        }));
      }
      scene.add(missionGroup);
      if (looksOn) buildLooks(path, at);
      // The tally, because "which ones are red" is answerable by looking and
      // "are there any" is not -- a single red leg on the far side of a
      // building is invisible until you orbit round to it.
      const n = (state) => parts[state].length / 2;
      onStatus(`${n(1)} leg${n(1) === 1 ? '' : 's'} into something, ${n(2)} clear`
        + (n(0) ? `, ${n(0)} over ground not fetched` : ''));
      return;
    }

    // One line per RUN of same-pass waypoints, in that pass's own colour --
    // the way the map and the flat view both draw it. This was a single blue
    // polyline for the whole flight, which made the survey view a picture of a
    // different mission: on the left a green orbit and an orange grid, on the
    // right one blue scribble.
    let run = [];
    let runPass = path[0]?.pass;
    const flushRun = () => {
      if (run.length > 1) {
        const color = asHex(PASS_COLOR[runPass] ?? PASS_FALLBACK);
        // Seen through what stands in front of it, faintly. A facade flies
        // in the street between two blocks, and from almost anywhere the
        // block in front hid most of it -- "the waypoints seem incomplete",
        // Lagos 2026-11-14. Drawn first and without the depth test, so the
        // solid line on top covers it wherever the route is in plain view.
        missionGroup.add(fatLine(run, {
          color, linewidth: 2, transparent: true, opacity: 0.35, depthTest: false,
        }));
        missionGroup.add(fatLine(run, { color, linewidth: 3 }));
      }
      run = run.length ? [run[run.length - 1]] : [];
    };
    for (const w of path) {
      if (w.pass !== runPass) { flushRun(); runPass = w.pass; }
      run.push(at(w));
    }
    flushRun();

    // The stations themselves, so a pass reads as the shots it is rather than
    // as one continuous stroke. Grouped by pass so each keeps its own colour.
    const byPass = new Map();
    for (const w of path) {
      if (!byPass.has(w.pass)) byPass.set(w.pass, []);
      byPass.get(w.pass).push(at(w));
    }
    // A fixed size on screen, round, rimmed -- the map's stop dots. They were
    // 2.2 m squares, which vanish from a hundred metres back and are blobs
    // from ten. Photo stops only: a transit point is a corner, not a shot.
    for (const [pass, pts] of byPass) {
      if (pass === 'transit') continue;
      const g = new THREE.BufferGeometry().setFromPoints(pts);
      missionGroup.add(new THREE.Points(g, new THREE.PointsMaterial({
        color: asHex(PASS_COLOR[pass] ?? PASS_FALLBACK), size: STOP_PX * (window.devicePixelRatio || 1),
        sizeAttenuation: false, map: dotSprite, transparent: true, alphaTest: 0.5,
      })));
    }

    if (looksOn) buildLooks(path, at);

    // The legs the collision check flagged, drawn over the top in its colours.
    // A strike and a near miss are not the same news, so they are not the same
    // colour here either.
    for (const leg of [...(hazard?.legs ?? []), ...(meshHazard?.legs ?? [])]) {
      missionGroup.add(fatSegments([at(leg.a), at(leg.b)], {
        color: asHex(LEG_COLOR[leg.grade] ?? LEG_COLOR.near),
        // Thicker than the flight it is drawn over, because it is the part of
        // it you must not miss.
        linewidth: leg.grade === 'strike' ? 5 : 4,
      }));
    }
    scene.add(missionGroup);
  }

  // Where each camera is pointed, as the pyramid it actually sees -- apex at
  // the aircraft, base a rectangle at the camera's real field of view. Which is
  // the picture you cannot get from the route alone: an orbit and a nadir grid
  // can fly the same circle and photograph completely different things, and
  // "inward", "outward" and "straight down" are properties of the camera and
  // not of the path.
  //
  // Where the lens is looking:
  // yaw and pitch come resolved from the planner (js/planner.js sets w.yaw for
  // every heading mode, and w.shots is the pitch fan at the stop), the cone
  // comes from the camera in js/camera.js, and the direction comes from the
  // orientation() that the coverage scorer uses -- so a wedge drawn here and a
  // frame counted as covered can never disagree.
  //
  // One LineSegments per pass rather than per wedge: 200 waypoints with a fan
  // at each is thousands of lines, and thousands of draw calls is how an
  // on-demand renderer becomes a slideshow when you drag.
  function buildLooks(path, at) {
    if (!path.length) return;
    // ENU (x east, y north, z up) to three.js (x east, y up, z south).
    const dir = (o) => new THREE.Vector3(o.x, o.z, -o.y);

    // How far a wedge reaches: a short pyramid at the aircraft, not out to
    // what it frames. Marched to the ground (until 2026-11-16) every wedge was
    // a full set of lines across the scene, and the Lagos facade's sixteen
    // drew a cage over the block the photos were of; Andrzej: "i wanted just
    // to see where the camera is pointed from the waypoint". A twentieth of
    // the flight's extent, 3-8 m, is big enough to read the direction and
    // small enough that neighbouring stops (~5 m apart on a facade) do not
    // overlap.
    const box = new THREE.Box3();
    for (const w of path) box.expandByPoint(at(w));
    const span = Math.max(box.getSize(new THREE.Vector3()).x, box.getSize(new THREE.Vector3()).z, 20);
    const len = Math.max(3, Math.min(8, span / 20));

    // Every waypoint is too many to see through, and this is a diagram of the
    // camera work rather than an inventory.
    const step = Math.max(1, Math.ceil(path.length / 70));
    const fv = fov(mission.cam);
    const th = Math.tan(fv.h / 2);
    const tv = Math.tan(fv.v / 2);
    const corners = [[1, 1], [1, -1], [-1, -1], [-1, 1]];

    const byPass = new Map();
    for (let i = 0; i < path.length; i += step) {
      const w = path[i];
      const apex = at(w);
      for (const pitch of w.shots?.length ? w.shots : [w.pitch ?? -90]) {
        const o = orientation(w.yaw ?? 0, pitch);
        const f = dir(o.forward);
        const r = dir(o.right);
        const u = dir(o.up);
        const far = corners.map(([sx, sy]) => apex.clone().add(
          f.clone().addScaledVector(r, sx * th).addScaledVector(u, sy * tv)
            .normalize().multiplyScalar(len)));
        if (!byPass.has(w.pass)) byPass.set(w.pass, []);
        const seg = byPass.get(w.pass);
        // Four rays out to the corners, and the rectangle they land on.
        for (let k = 0; k < 4; k++) {
          seg.push(apex, far[k]);
          seg.push(far[k], far[(k + 1) % 4]);
        }
      }
    }

    for (const [pass, pts] of byPass) {
      const g = new THREE.BufferGeometry().setFromPoints(pts);
      missionGroup.add(new THREE.LineSegments(g, new THREE.LineBasicMaterial({
        color: asHex(PASS_COLOR[pass] ?? PASS_FALLBACK),
        // Faint, but not invisible. 0.34 was lost against a photographic
        // surface once the mesh replaced flat classification colours.
        transparent: true, opacity: 0.62,
      })));
    }
  }

  // The flight is the subject and the ground is what it is in, so the frame is
  // the flight's own extent with room around it -- not the surface's, which can
  // be bigger than the flight and off to one side of it when the crop runs into
  // the edge of a tile.
  //
  // Aimed at ground level under the middle of the flight rather than at the
  // flight's own middle, and set low: looking ACROSS a place is what shows a
  // tower standing beside your orbit. Looking down on it is a map.
  function frameCamera() {
    if (!surfaceMesh && !meshGroup) return;
    const path = mission?.exported ?? mission?.waypoints ?? [];
    const frame = frameOf();
    const box = new THREE.Box3();
    for (const w of path) {
      const l = frame.toLocal(w.lat, w.lon);
      box.expandByPoint(new THREE.Vector3(l.x, w.alt, -l.y));
    }
    // No flight to frame: frame the ground instead, which is the whole reason
    // the view opens without one.
    if (!path.length) {
      for (const t of meshGroup?.children ?? []) {
        t.geometry.computeBoundingBox();
        box.union(t.geometry.boundingBox);
      }
      // The whole surface, height included. This was the origin alone -- a
      // point at the datum -- which framed a city block well enough and on
      // Mnich put the camera 280 m up, inside a face that rises 600 m across
      // the crop, looking at rock from a few metres away.
      if (surfaceMesh) {
        surfaceMesh.geometry.computeBoundingBox();
        box.union(surfaceMesh.geometry.boundingBox);
      }
      if (box.isEmpty()) return;
    }
    const centre = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    // Floored at 180 m, which is the fix for the thing that made this view
    // unreadable on a tight site: fitting a 30 m flight put the camera 40 m
    // out, and 40 m from the middle of a street of tenements is inside the
    // block, facing a wall, with no neighbourhood behind it. The flight is
    // still the subject; it just is not the whole picture.
    const span = Math.max(size.x, size.z, 180) * 1.35;
    const dist = (span / 2) / Math.tan((camera.fov * Math.PI) / 360);
    // At the datum with a flight, which is what its heights count from. With
    // none, at the middle of the ground's own height range: a valley floor
    // and a ridge 600 m above it are both the subject, and aiming at the floor
    // put the ridge off the top of the screen.
    controls.target.set(centre.x, path.length ? 0 : centre.y, centre.z);
    // 0.62 rad above the horizon, the angle the service's viewer opens at, so
    // the two pictures of the same ground start from the same place. Still low
    // enough that you are looking ACROSS the site -- which is what shows a
    // tower standing beside your orbit -- rather than down on a map of it.
    camera.position.set(centre.x, controls.target.y + dist * Math.sin(0.62), centre.z + dist * Math.cos(0.62));
    // The one place update() belongs: the camera was moved from code, so the
    // controls have to be told before the next draw.
    controls.update();
  }

  // The ground outside Poland, so it can be painted. Over Capo Calava on
  // 2026-11-08 the north-west cliff could be found and pointed at, but not
  // marked: painting lived only on GUGiK's LiDAR. So where the app has a
  // terrain grid of its own (js/terrain.js -- the Region's 2 m in Sicily), it
  // is copied into the same `loaded` structure loadFor fills, and the paint,
  // the heat, the drape and the framing all work on it unchanged.
  //
  // In a transverse Mercator centred on the site, not PUWG92: every reader
  // here goes through surface.js's `proj`, and PUWG92 is 2.6 km out by
  // Portugal (see siteProjection). The paint cells, the crop and the drape
  // are all in whichever projection is current.
  //
  // A PICTURE, and for painting. 1 m cells copied nearest-neighbour from a
  // 2 m grid in another projection are not the grid the flight is judged on,
  // so this mode never answers checkFlight or floorAt (see `fromTerrain`):
  // js/terrain.js reads its own grid, natively, for that.
  let groundSource = null;   // async ({ lat, lon, path }) -> terrain grid | null
  async function loadFromGround(lat, lon) {
    const path = mission?.exported ?? mission?.waypoints ?? [{ lat, lon }];
    const g = await groundSource({ lat, lon, path });
    if (!g) throw new Error('no terrain model here');
    let eMin = Infinity; let eMax = -Infinity; let nMin = Infinity; let nMax = -Infinity;
    for (const w of path) {
      const q = proj.fwd(w.lat, w.lon);
      eMin = Math.min(eMin, q.east); eMax = Math.max(eMax, q.east);
      nMin = Math.min(nMin, q.north); nMax = Math.max(nMax, q.north);
    }
    const CELL = 1;
    const side = Math.min(MAX_SIDE_M, Math.max(eMax - eMin, nMax - nMin) + 2 * MARGIN_M);
    const N = Math.round(side / CELL);
    const e0 = Math.round((eMin + eMax) / 2 - side / 2);
    const n0 = Math.round((nMin + nMax) / 2 - side / 2);
    const key = `grid|${N}|${e0}|${n0}|${g.e0},${g.n0},${g.cols}`;
    if (loaded && loaded.key === key) return loaded;

    // PUWG92 -> the grid's own metres, as an affine fitted at the middle:
    // one inverse and three forward projections, instead of 1.4 M of each.
    const ec = e0 + side / 2;
    const nc = n0 + side / 2;
    const at = (e, n) => { const w = proj.inv(e, n); return g.toGrid(w.lat, w.lon); };
    const o = at(ec, nc);
    const de = at(ec + 100, nc);
    const dn = at(ec, nc + 100);
    const toG = (e, n) => ({
      x: o.east + ((e - ec) * (de.east - o.east) + (n - nc) * (dn.east - o.east)) / 100,
      y: o.north + ((e - ec) * (de.north - o.north) + (n - nc) * (dn.north - o.north)) / 100,
    });
    const top = g.n0 + g.rows * g.cell;
    const z = new Float32Array(N * N).fill(NaN);
    let base = Infinity;
    for (let row = 0; row < N; row++) {
      const n = n0 + side - (row + 0.5) * CELL;
      for (let col = 0; col < N; col++) {
        const q = toG(e0 + (col + 0.5) * CELL, n);
        const gc = Math.floor((q.x - g.e0) / g.cell);
        const gr = Math.floor((top - q.y) / g.cell);
        if (gc < 0 || gr < 0 || gc >= g.cols || gr >= g.rows) continue;
        const v = g.z[gr * g.cols + gc];
        if (!Number.isFinite(v)) continue;
        z[row * N + col] = v;
        if (v < base) base = v;
      }
    }
    if (!Number.isFinite(base)) throw new Error('no terrain model here');
    const height = new Uint16Array(N * N);
    const kind = new Uint8Array(N * N);
    for (let i = 0; i < z.length; i++) {
      if (Number.isNaN(z[i])) continue;   // kind 0: drawn as unmeasured, not as ground
      height[i] = Math.min(65535, Math.round((z[i] - base) * 100));
      // Sea level is water; everything above it is bare earth, which is all a
      // terrain model knows.
      kind[i] = z[i] <= 0.05 ? 4 : 1;
    }
    const sw = proj.inv(e0, n0);
    const ne = proj.inv(e0 + side, n0 + side);
    const meta = {
      grid: N, cellMetres: CELL, tileMetres: side,
      origin: { east: e0, north: n0 },
      base: +base.toFixed(2),
      bounds: { south: sw.lat, west: sw.lon, north: ne.lat, east: ne.lon },
      tiles: [], wanted: 0, unbuilt: 0,
      sources: [{ year: GROUND_NAMES[g.source] ?? GROUND_NAMES.tinitaly }],
      // DGT's grid is the SURFACE (roofs, canopy); SITR and TINITALY are bare
      // earth. Saying "bare earth" over Lagos's tower blocks was wrong.
      bare: g.source !== 'dgt',
    };
    const next = { key, meta, base: meta.base, height, kind, ortho: null, buildings: [], fromTerrain: true };
    Object.assign(next, await drape(meta));
    loaded = next;
    return loaded;
  }

  // Where nothing measured the ground: the map's photograph on a flat plane at
  // the takeoff's height. This was js/view3d.js's whole picture, a second
  // renderer with its own frustums, dots and colours; on 2026-11-15 Andrzej
  // asked for one way of drawing a mission ("those changes are not
  // necessary, aim for best ux"), so the flat ground moved in here and that
  // renderer was deleted.
  //
  // `fromTerrain`, so it never answers checkFlight or floorAt: a plane at zero
  // would call every flight clear of buildings it simply does not contain.
  // 4 m cells, because there is nothing in a plane for finer ones to show.
  async function loadFlat(lat, lon) {
    const path = mission?.exported ?? mission?.waypoints ?? [{ lat, lon }];
    let eMin = Infinity; let eMax = -Infinity; let nMin = Infinity; let nMax = -Infinity;
    for (const w of path) {
      const q = proj.fwd(w.lat, w.lon);
      eMin = Math.min(eMin, q.east); eMax = Math.max(eMax, q.east);
      nMin = Math.min(nMin, q.north); nMax = Math.max(nMax, q.north);
    }
    const CELL = 4;
    const side = Math.min(MAX_SIDE_M, Math.max(eMax - eMin, nMax - nMin) + 2 * MARGIN_M);
    const N = Math.round(side / CELL);
    const e0 = Math.round((eMin + eMax) / 2 - side / 2);
    const n0 = Math.round((nMin + nMax) / 2 - side / 2);
    const key = `flat|${N}|${e0}|${n0}`;
    if (loaded && loaded.key === key) return loaded;
    const sw = proj.inv(e0, n0);
    const ne = proj.inv(e0 + side, n0 + side);
    const meta = {
      grid: N, cellMetres: CELL, tileMetres: side,
      origin: { east: e0, north: n0 },
      base: 0,
      bounds: { south: sw.lat, west: sw.lon, north: ne.lat, east: ne.lon },
      tiles: [], wanted: 0, unbuilt: 0,
      sources: [{ year: 'No measured ground here' }],
      bare: true, flat: true,
    };
    const next = { key, meta, base: 0, height: new Uint16Array(N * N), kind: new Uint8Array(N * N).fill(1),
      ortho: null, buildings: [], fromTerrain: true };
    Object.assign(next, await drape(meta));
    loaded = next;
    return loaded;
  }

  async function openFlat(c, why = null) {
    if (inPoland(c.lat0, c.lon0)) {
      if (proj.name !== PUWG92_PROJ.name) { setProjection(PUWG92_PROJ); loaded = null; }
    } else if (proj.name !== siteProjection(c.lon0).name) {
      setProjection(siteProjection(c.lon0));
      loaded = null;
    }
    meshMode = false;
    framedMesh = false;
    dropMesh();
    onMesh(null);
    await loadFlat(c.lat0, c.lon0);
    buildSurface();
    onLoading(null);
    onStatus(`No measured ground here${why ? ` — ${why}` : ''}: the map's photo, flat. `
      + 'Nothing in it is checked against the flight.');
    render();
  }

  // One raster over the ground the flight actually crosses, stitched from
  // however many 500 m tiles that takes.
  //
  // The view used to load the ONE tile /v1/locate named, and a site near a tile
  // edge -- which is most of them, since the grid knows nothing about where
  // anybody flies -- had half its orbit hanging over nothing. The status line
  // admitted it and that was all.
  //
  // Stitching rather than drawing a mesh per tile, because every other thing
  // here already reads one `meta`: the crop, the wall mask, the drape, the
  // datum, groundAt. A synthesised meta over the crop keeps all of it working
  // and is one array instead of a scene graph.
  //
  // Square, because the grid is indexed as `row * grid + col` throughout, and
  // capped, because this is memory: 1200 m of side is 2400 cells, 5.8 M of
  // them, 17 MB across the two arrays.
  const MAX_SIDE_M = 1200;

  const CROP_CELL = 0.5;   // m, the survey tiles' own cell
  const SURVEY_TILE = 500; // m, one survey tile's edge

  // The LiDAR surface under the flight: the crop, its tiles, the map draped
  // over it and the buildings standing on it. Cached by crop -- the same
  // flight asks again on every replan.
  async function loadFor(lat, lon, { signal } = {}) {
    boot();
    const here = await ask(`/v1/locate?lat=${lat}&lon=${lon}`, { signal });
    if (!here.ok) throw new Error('outside the survey');
    const { tile } = await here.json();
    const crop = cropFor(lat, lon);
    if (loaded && loaded.key === crop.key) return loaded;

    const { parts, skipped } = await surveyTiles(crop, signal);
    if (!parts.length) throw new Error('no LiDAR here');
    const { e0, n0, side, cells } = crop;
    const { base, height, kind } = stitch(parts, { e0, n0, side, cell: CROP_CELL });
    const meta = {
      grid: cells,
      cellMetres: CROP_CELL,
      tileMetres: side,
      origin: { east: e0, north: n0 },
      base: +base.toFixed(2),
      bounds: (() => {
        const sw = proj.inv(e0, n0);
        const ne = proj.inv(e0 + side, n0 + side);
        return { south: sw.lat, west: sw.lon, north: ne.lat, east: ne.lon };
      })(),
      // Which tiles this is made of, so the buildings can be asked for per tile
      // and the status can say how wide the picture really is.
      tiles: parts.map((q) => q.t),
      wanted: crop.want.length,
      // Context tiles nobody has built. Not an error, and not something to fix
      // by building them: they are neighbourhood, and the aircraft is not
      // going there.
      unbuilt: skipped,
    };
    loaded = {
      key: crop.key, tn: tile.tn, te: tile.te, meta, base: meta.base, height, kind,
      ...(await drape(meta)),
      buildings: await buildingsOn(meta, signal),
    };
    return loaded;
  }

  // The ground to cover: the flight, plus the margin, squared off -- or, with
  // no flight yet, the point the view was anchored at and nothing more.
  function cropFor(lat, lon) {
    const path = mission?.exported ?? mission?.waypoints
      ?? [{ lat: frameOf().lat0, lon: frameOf().lon0 }];
    let eMin = Infinity; let eMax = -Infinity; let nMin = Infinity; let nMax = -Infinity;
    for (const w of path) {
      const q = proj.fwd(w.lat, w.lon);
      eMin = Math.min(eMin, q.east); eMax = Math.max(eMax, q.east);
      nMin = Math.min(nMin, q.north); nMax = Math.max(nMax, q.north);
    }
    if (!Number.isFinite(eMin)) {
      const q = proj.fwd(lat, lon);
      eMin = eMax = q.east; nMin = nMax = q.north;
    }
    const side = Math.min(MAX_SIDE_M, Math.max(eMax - eMin, nMax - nMin) + 2 * MARGIN_M);
    const cells = Math.round(side / CROP_CELL);
    // Snapped to the cell grid the tiles use, so a stitched cell lines up with
    // the cell it is copied from and nothing is resampled.
    const e0 = Math.round(((eMin + eMax) / 2 - side / 2) / CROP_CELL) * CROP_CELL;
    const n0 = Math.round(((nMin + nMax) / 2 - side / 2) / CROP_CELL) * CROP_CELL;
    // WHICH TILES MAY COST SOMETHING, and this distinction is the whole reason
    // browsing around cannot quietly pull gigabytes.
    //
    // A cold tile is ~223 MB of LiDAR fetched from GUGiK and minutes of CPU. So
    // the margin -- which is context, there to stop the view being a patch of
    // ground with no neighbourhood -- is never allowed to commission one. Only
    // the ground the AIRCRAFT ACTUALLY CROSSES is worth that, because the
    // clearance depends on it.
    //
    // Without the split, a 30 m site dropped near a tile corner spans 430 m
    // with the margin and touches four tiles: ~892 MB, unasked, for one view.
    // A 200 m site reaches nine, which is 2 GB. With it, the same site
    // commissions the one or two tiles it is flown over and takes the rest only
    // if they happen to be built already.
    const inTiles = (a0, a1, b0, b1) => {
      const out = [];
      for (let tn = Math.floor(b0 / SURVEY_TILE); tn <= Math.floor((b1 - 0.001) / SURVEY_TILE); tn++) {
        for (let te = Math.floor(a0 / SURVEY_TILE); te <= Math.floor((a1 - 0.001) / SURVEY_TILE); te++) {
          out.push({ tn, te });
        }
      }
      return out;
    };
    // The flight's own footprint, with a few metres of slack so a waypoint on a
    // boundary does not depend on rounding.
    const flown = inTiles(eMin - 5, eMax + 5, nMin - 5, nMax + 5);
    const want = inTiles(e0, e0 + side, n0, n0 + side);
    return {
      e0, n0, side, cells, want,
      isFlown: (t) => flown.some((f) => f.tn === t.tn && f.te === t.te),
      key: `${cells}|${e0}|${n0}|${want.map((t) => `${t.tn}/${t.te}`).join(',')}`,
    };
  }

  // Flown tiles first, so the ground under the aircraft is there even if a
  // context tile is slow. A tile that fails is skipped: better a surface with a
  // hole in it, marked as unmeasured, than no surface at all.
  async function surveyTiles({ want, isFlown }, signal) {
    const order = [...want].sort((a, b) => Number(isFlown(b)) - Number(isFlown(a)));
    const building = order.filter(isFlown).length;
    const parts = [];
    let skipped = 0;
    for (let i = 0; i < order.length; i++) {
      const t = order[i];
      const flownOne = isFlown(t);
      const which = building > 1 && flownOne ? ` (${i + 1} of ${building})` : '';
      onStatus(`Asking for the survey${which}…`);
      onLoading({ stage: `Asking for the survey${which}…`, frac: null });
      try {
        // `peek=1` for context: it answers 404 for a tile nobody has built and
        // does not start building it.
        const metaRes = await poll(`/v1/scene/${t.tn}/${t.te}.json${flownOne ? '' : '?peek=1'}`, {
          signal,
          onWait: () => {
            onStatus(`First look at this ground${which} — building it from the LiDAR. `
              + 'A few minutes and a few hundred megabytes.');
            onLoading({ stage: `Building the survey for this ground${which}`,
              detail: 'First visit here: the national LiDAR is downloaded and processed. '
                + 'A few minutes, once — after that it opens instantly.',
              frac: null, since: Date.now() });
          },
        });
        const m = await metaRes.json();
        if (m.empty) continue;
        onStatus(`Downloading the surface${which}…`);
        const g = m.grid;
        // Two bytes of height and one of class per cell, decompressed -- the
        // header length is the gzipped size and would overrun (see readAll).
        const bytes = g * g * 3;
        const buf = await poll(`/v1/scene/${t.tn}/${t.te}`, { signal })
          .then((r) => readAll(r, bytes, (got) => {
            onLoading({ stage: `Downloading the survey${which}`, frac: got / bytes,
              detail: `${(got / 1048576).toFixed(1)} of ${(bytes / 1048576).toFixed(1)} MB` });
          }));
        parts.push({ t, meta: m, height: new Uint16Array(buf, 0, g * g), kind: new Uint8Array(buf, g * g * 2, g * g) });
      } catch (e) {
        if (signal?.aborted) throw e;
        // A context tile that is simply not built yet is the expected case, not
        // a failure: it is the reason `peek` exists.
        if (flownOne) console.warn(`tile ${t.tn}/${t.te} could not be loaded:`, e);
        else skipped++;
      }
    }
    return { parts, skipped };
  }

  // The picture comes from the map, always. The LiDAR measures the depth and
  // the map provides the graphics, and that division is the whole design:
  // look straight down at this surface and you are looking at the left-hand
  // pane, because it is the same imagery.
  //
  // GUGiK's own orthophoto used to be fetched here in preference and it is
  // gone. It was the better source on paper -- the same photograph the
  // heights were measured from, in the same projection, no transform at all
  // -- but it bought nothing that survived measurement, and it cost the
  // thing that matters. It does not exist over most of the country, so the
  // survey view fell back to flat classification colours and read as a grey
  // abstraction; that was the original complaint. And the two panes showed
  // different pictures of the same ground for no reason a user could see.
  //
  // The alignment worry that justified preferring it was tested rather than
  // asserted -- see basemapTexture -- and the two agree to under a metre.
  async function drape(meta) {
    onStatus('Draping the map…');
    onLoading({ stage: 'Draping the map imagery…', frac: null });
    try {
      const got = await basemapTexture(meta);
      // The first drape is the whole crop, and it stays as the WIDE layer
      // under every sharper patch drawn later (setPatch).
      return { wide: got?.tex ?? null, ortho: got?.tex ?? null, orthoBox: got?.box ?? null, orthoMpp: got?.metresPerPixel ?? null };
    } catch (e) {
      // Classification colours instead, which is no less true -- but say so.
      // A bare catch here hid a ReferenceError through several rounds of
      // testing, and "the picture is missing" is indistinguishable from "this
      // ground has no picture" unless the error is spoken.
      console.warn('the map could not be draped:', e);
      return { wide: null, ortho: null };
    }
  }

  // The buildings, as solids with walls -- the one thing the surface cannot
  // hold. Not fatal if it fails: the surface stands on its own and the wall
  // marking goes back to being the only thing said about a facade, which is
  // what yesterday's behaviour was.
  // Per tile, like the surface, and the rings arrive in THAT tile's metres --
  // so each is shifted into the stitch before anything downstream sees a
  // mixture. Getting this wrong would mark walls half a kilometre from the
  // buildings they belong to.
  async function buildingsOn(meta, signal) {
    onStatus('Asking for the buildings…');
    const out = [];
    for (const t of meta.tiles) {
      try {
        const got = await ask(`/v1/buildings/${t.tn}/${t.te}`, { signal });
        if (!got.ok) continue;
        const de = t.te * SURVEY_TILE - meta.origin.east;
        const dn = t.tn * SURVEY_TILE - meta.origin.north;
        for (const b of (await got.json()).buildings ?? []) {
          out.push({ ...b, ring: b.ring.map(([e, n]) => [e + de, n + dn]) });
        }
      } catch (e) {
        // The surface stands on its own; the wall marking falls back to the
        // step heuristic, which is what it did before there were footprints.
        console.warn(`buildings for ${t.tn}/${t.te} could not be loaded:`, e);
      }
    }
    return out;
  }

  // The camera rides along when the frame or the datum moves: the view is
  // kept, moved by however far the origin and the datum moved, so the same
  // ground stays under the cursor. A camera left at the old numbers looked at
  // a spot the new origin's offset away -- the view leapt on the first brush
  // stamp (it makes the plan, the plan brings its own origin), and the rest of
  // the stroke landed on whatever was under the cursor then: three blocks
  // smeared together at Lagos, 2026-11-13.
  //
  // ONE owner, keyed on the frame the camera's numbers are in (viewSet). The
  // move was made twice -- by setMission for the mesh and by buildSurface for
  // the LiDAR and the terrain -- and over the latter both ran, so the first
  // plan moved the camera twice the frame's move and the view landed 97 m off
  // what you were looking at: Lagos, 2026-11-17, "the view jumps".
  function keepView(frame, datum = viewSet?.datum ?? 0) {
    if (!camera || !controls) return;
    if (!viewSet) { viewSet = { lat0: frame.lat0, lon0: frame.lon0, datum }; return; }
    if (viewSet.lat0 === frame.lat0 && viewSet.lon0 === frame.lon0 && viewSet.datum === datum) return;
    const o = frame.toLocal(viewSet.lat0, viewSet.lon0);
    const shift = new THREE.Vector3(o.x, viewSet.datum - datum, -o.y);
    camera.position.add(shift);
    controls.target.add(shift);
    controls.update();
    viewSet = { lat0: frame.lat0, lon0: frame.lon0, datum };
  }

  // Everything drawn from a flight, gone with it. Not the capture: it is not
  // the plan's, and the frame it is drawn in survives (the anchor takes over),
  // so it stays exactly where it was.
  function dropMission() {
    if (missionGroup) { scene.remove(missionGroup); dropFat(missionGroup); missionGroup = null; }
    if (wireGroup) { scene.remove(wireGroup); wireGroup = null; }
    meshHazard = null;
    buildCapture();
    buildLevelChips();
    onMesh(null);
    render();
  }

  // A ground without a mesh must not inherit the last one's. meshMode used to
  // stay true, so the survey view kept drawing the previous city's tiles,
  // buildWires measured heights off its grid, and buildSurface was never
  // reached at all.
  function leaveMesh() {
    meshMode = false;
    framedMesh = false;
    dropMesh();
    onMesh(null);
  }

  // Outside Poland there is no mesh and no LiDAR to ask the service for, only
  // the app's own terrain grid (loadFromGround).
  async function openTerrain(c) {
    // Before anything is projected: see siteProjection in surface.js.
    if (proj.name !== siteProjection(c.lon0).name) { setProjection(siteProjection(c.lon0)); loaded = null; }
    leaveMesh();
    onStatus('Building the 3D ground from the terrain model…');
    onLoading({ stage: 'Building the 3D ground…', frac: null });
    const terrain = await loadFromGround(c.lat0, c.lon0).catch(() => null);
    if (!terrain) { await openFlat(c); return; }
    buildSurface();
    onLoading(null);
    onStatus(`${loaded.meta.sources[0].year}${loaded.meta.bare ? ' bare earth — no trees or buildings in it' : ', roofs and trees included'}. `
      + 'Paint what you want captured; the flight is still checked against the model itself.');
    render();
  }

  // The mesh first, always, because where it exists it is the better picture
  // by a wide margin -- centimetres against half a metre, and walls that were
  // photographed rather than inferred. It is asked for before the LiDAR rather
  // than instead of it, so the fallback costs one small request and not a
  // heightfield built and thrown away. False when there is none here.
  async function openMesh(c, signal) {
    onStatus('Looking for a photogrammetric mesh…');
    if (!loaded) onLoading({ stage: 'Looking for a detailed model…', frac: null });
    const mesh = await loadMeshTile(c.lat0, c.lon0, { signal })
      .catch(() => ({ ok: false, why: 'the mesh service did not answer' }));
    if (!mesh.ok) return false;
    const first = !framedMesh;
    meshMode = true;
    // Only the first time. Leaving the view and coming back used to reset the
    // camera, so any trip to the map to click something cost you the angle
    // you had lined up.
    if (first) {
      frameCamera();
      framedMesh = true;
      viewSet = { lat0: c.lat0, lon0: c.lon0, datum: 0 };   // a mesh's heights are from its own zero
    }
    onLoading(null);
    showMesh();
    // The survey's trees on top (buildCloud), after the mesh is up.
    if (cloud) buildCloud();
    loadCloud();
    // And then the neighbours you had last time, on top of the picture that
    // is already up rather than instead of it -- the first tile is the one
    // you are waiting for.
    if (await restoreTiles({ signal })) showMesh();
    return true;
  }
  function showMesh() {
    reportMesh();
    buildPads();
    buildWires();
    render();
    sayMesh();
  }

  // No mesh over this ground, which is most of the country: the LiDAR
  // heightfield, exactly as before.
  async function openLidar(c, signal) {
    leaveMesh();
    onStatus('No mesh here — building the LiDAR surface instead…');
    await loadFor(c.lat0, c.lon0, { signal });
    onLoading({ stage: 'Building the 3D surface…', frac: 1 });
    buildSurface();
    onLoading(null);
    onStatus(lidarSummary());
    render();
  }
  function lidarSummary() {
    const n = loaded.meta.tiles?.length ?? 1;
    const plural = (k, one, many) => (k === 1 ? one : many);
    return `${loaded.meta.sources?.[0]?.year ?? 'LiDAR'} survey, `
      + `${loaded.meta.cellMetres * loaded.step} m cells, `
      + `${(loaded.cells / 1000).toFixed(0)}k points, `
      + `${plural(n, 'one tile', `${n} tiles stitched`)}, `
      + 'heights above your takeoff point.'
      + (loaded.missing
        ? ` ${loaded.missing} ${plural(loaded.missing, 'tile', 'tiles')} would not build, so there `
          + `${plural(loaded.missing, 'is a hole', 'are holes')} in it.`
        : '')
      + (loaded.meta.unbuilt
        ? ` The ground around it is not surveyed yet — ${loaded.meta.unbuilt} `
          + `neighbouring ${plural(loaded.meta.unbuilt, 'tile', 'tiles')}, not fetched, `
          + 'because your flight does not go there.'
        : '')
      + (loaded.clipped ? ' The site is bigger than this view will stitch — what you see stops there.' : '');
  }

  const api = {
    // The mission is pushed on every replan. Rebuilding the
    // flight is cheap; the surface is not, so it is only rebuilt when the frame
    // it is expressed in has actually moved.
    setMission(m, h) {
      const was = frameOf();
      const moved = !was || !m
        || was.lat0 !== m.frame.lat0 || was.lon0 !== m.frame.lon0;
      // A flight arriving over ground that was loaded without one brings its
      // own origin, and every tile vertex is already baked into the old one.
      // Metres are metres, so the fix is a translation of the whole group
      // rather than 19 MB a tile again: the two frames are tangent planes a
      // few hundred metres apart, and what that leaves is the difference in
      // meridian convergence -- under a centimetre over the 700 m these tiles
      // are allowed to spread.
      if (m && was && anchor && !mission && moved) rebaseMesh(was, m.frame);
      if (m && was && moved) keepView(m.frame);
      mission = m;
      // Only a real flight replaces the anchor. setMission(null) arrives on
      // every replan of an empty site -- the app clears the plan when the last
      // point goes -- and clearing the anchor there threw away the frame the
      // view was standing on before it had drawn a single tile.
      // Clearing the points does not clear the GROUND, so the frame the
      // ground is drawn in has to survive: the mission's own frame becomes the
      // anchor, and the tiles, the squares and click-to-fetch all keep working
      // in the coordinates they are already in.
      if (m) anchor = null; else if (was) anchor = was;
      hazard = h;
      if (!renderer) return;
      // The paint is kept in lat/lon; redraw it in whichever frame is now in
      // charge, or the first stroke's own plan moves it off what was painted.
      if (moved) { buildPaint(); buildCloud(); }
      // No flight: take the flight away. This used to `return` here with the
      // mission already nulled, so Clear left the last plan's orbits, its
      // chips and its camera wedges drawn over the mesh -- and every one of
      // them belonged to a plan that no longer existed.
      if (!mission) { dropMission(); return; }
      // The view can be open before there is anything to look at -- picked
      // straight from the address bar, before a single point is tapped -- and
      // then it is the arrival of a flight that has to start the loading. Not
      // doing this left the survey blank for exactly that entry, which is the
      // one a shared link uses.
      // `loaded` is the LiDAR, and mesh mode never sets it -- so without the
      // second test every replan reopened the view and re-fetched the mesh,
      // which is 7.3 MB a time.
      if (!loaded && !meshTiles.size) { api.open(); return; }
      // Re-checked, not just redrawn. The whole point of the finding is that
      // acting on it makes it go away, and a stale "25 legs fly into
      // buildings" after you raised the flight is worse than no finding: it
      // says the fix did not work when it did.
      // Everything the mesh view draws from the mission, on every replan, in
      // whatever view is up. reportMesh builds the mission itself, so calling
      // buildMission first was drawing it twice; and buildWires was not called
      // at all, so wires kept the heights of the plan before last.
      if (meshTiles.size) { reportMesh(); buildWires(); render(); return; }
      // buildSurface reports when it finishes; an unmoved replan reports here,
      // because every replan can fly into something the last one did not.
      if (moved) buildSurface(); else { reportMesh(); render(); }
    },

    // The same list the map draws, so the two pictures cannot disagree about
    // where a wire is.
    setWires(paths) {
      wirePaths = paths ?? [];
      if (!renderer) return;
      buildWires();
      render();
    },

    // Where to stand when there is no flight yet.
    //
    // The survey view used to answer "tap out a site first", which makes the
    // ground -- the thing it exists to show -- conditional on the thing you
    // want the ground in order to plan. So the app hands it wherever the map
    // is looking and it loads the mesh there; a mission arriving later brings
    // its own frame and the tiles are moved into it, see rebaseMesh.
    //
    // Moving the anchor itself is the one case that cannot be salvaged: it is
    // a different neighbourhood, and the tiles are 100 m squares baked into
    // the old origin. They go.
    // Where this view's ground is centred, so the app can tell when the map
    // has moved off it.
    origin() {
      const f = frameOf();
      return f ? { lat: f.lat0, lon: f.lon0 } : null;
    },
    setAnchor({ lat, lon } = {}) {
      if (mission || !Number.isFinite(lat) || !Number.isFinite(lon)) return false;
      if (anchor && Math.abs(anchor.lat0 - lat) < 1e-7 && Math.abs(anchor.lon0 - lon) < 1e-7) return false;
      if (anchor) { dropMesh(); meshMode = false; framedMesh = false; onMesh(null); }
      // Somewhere else entirely: that ground gets framed when it arrives.
      viewSet = null;
      anchor = frame(lat, lon);
      if (scene) buildPaint();
      return true;
    },

    // Paint mode: a left-drag paints instead of panning. The wheel still
    // zooms and a right-drag still turns the view, so you can move about
    // mid-paint.
    setPaint(on) {
      paintOn = !!on;
      if (controls) controls.mouseButtons.LEFT = paintOn ? null : THREE.MOUSE.PAN;
      if (!paintOn) canvas.style.cursor = '';
    },
    clearPaint() {
      clearTimeout(paintTimer);
      paintTimer = null;
      painted.clear();
      if (cloud?.sel) {
        cloud.sel.fill(0);
        cloud.points?.geometry.getAttribute('aSel') && (cloud.points.geometry.getAttribute('aSel').needsUpdate = true);
      }
      if (scene) { buildPaint(); render(); }
    },
    // What was painted, to keep across a reload: the selected points as runs
    // of indices into THIS point set -- the service thins deterministically,
    // so the same request returns the same points in the same order, and the
    // key says which request that was -- plus nothing else; the painted
    // surface cells live in the app's own list.
    selectionState() {
      if (!cloud?.sel || !cloud.meta) return null;
      const runs = [];
      const sel = cloud.sel;
      for (let i = 0; i < sel.length; i++) {
        if (!sel[i]) continue;
        let j = i;
        while (j + 1 < sel.length && sel[j + 1]) j++;
        runs.push(i, j - i + 1);
        i = j;
      }
      return runs.length ? { key: cloudKey(cloud.meta), runs } : null;
    },
    // And back: surface cells now, the point selection whenever points
    // matching its key arrive (now, if they already have).
    restorePaint({ cells = [], selection = null } = {}) {
      painted.clear();
      for (const c of cells) {
        const q = proj.fwd(c.lat, c.lon);
        painted.set(`${Math.floor(q.east / PAINT_CELL)},${Math.floor(q.north / PAINT_CELL)}`, c);
      }
      pendingSel = selection;
      applyPendingSel();
      if (scene) { buildPaint(); render(); }
    },
    // 'painted': the points show what was selected. 'captured': the heat.
    setPaintView(view) {
      selView = view === 'painted';
      selOn.value = selView ? 1 : 0;
      render();
    },
    onPaint(fn) { onPaint = fn ?? (() => {}); },

    // Points or surface. Only offered once the points have arrived: onCloud
    // says whether this ground has them.
    setCloud(on) {
      cloudOn = !!on;
      if (cloud?.points) cloud.points.visible = cloudOn;
      treeCut.uTreeOn.value = meshMode && cloudOn && treeCut.uTree.value ? 1 : 0;
      applyBacking();
      render();
    },
    onCloud(fn) { onCloud = fn ?? (() => {}); },
    onLoading(fn) { onLoading = fn ?? (() => {}); },
    onViewMove(fn) { onViewMove = fn ?? (() => {}); },

    // The loaded survey as heights over the mission's local metres, above the
    // same zero the waypoints fly from -- for js/views.js. Null with no survey
    // loaded, or in the photogrammetric-mesh mode, which has no raster.
    sampler() {
      const f = frameOf();
      // Over a mesh, its own max-height grid (buildHeights): one metre cells
      // in the view's x/z, metres above the mesh's zero. Without it the
      // painted coverage, the heat and the bridging shots never ran over a
      // city at all -- Park Staszica read "low-angle" after a paint stroke.
      // The corner-max grid overstates what blocks a view, which can only
      // make coverage read worse than it is, never better.
      if (meshMode) {
        const h = heights;
        if (!h || !h.max) return null;
        return (x, y) => {
          const c = Math.floor(x - h.x0);
          const r = Math.floor(-y - h.z0);
          if (c < 0 || r < 0 || c >= h.nx || r >= h.nz) return null;
          const v = h.max[r * h.nx + c];
          return v === -Infinity ? null : v;
        };
      }
      if (!loaded?.meta || loaded.datum === undefined || !f) return null;
      return localSampler(loaded.meta, loaded.height, f, loaded.datum);
    },
    // [{ x, y, z, nx, ny, nz, heat }] in local metres; heat 0..1.
    // `size` is the sample spacing in metres: each dot is drawn a little
    // larger, so neighbouring soft dots meet and read as a surface.
    setHeat(list, { size = 3 } = {}) {
      if (!scene) return;
      buildHeat(list, size);
      render();
    },
    // The ground from its own heights instead of the photo (RELIEF_GLSL).
    setRelief(on) {
      reliefU.uRelief.value = on ? 1 : 0;
      if (renderer) render();
    },
    setHeatVisible(on) {
      heatOn = !!on;
      heatU.uHeatOn.value = heatOn && heatU.uHeat.value ? 1 : 0;
      pointHeatOn.value = heatOn && cloud?.vox ? 1 : 0;
      render();
    },

    // Whether the picture is the points, so the app scores what is drawn.
    cloudShown() { return !!(cloud?.points && cloudOn); },

    // The points as voxels for scoring: one sample per occupied cube of side
    // `step` inside the box, placed at the first point that fell in it, with
    // no normal (js/views.js judges those by sight line alone). Every point in
    // the box remembers its voxel, so the heat can come back to all of them.
    voxelSamples({ x0, x1, y0, y1, step }) {
      if (!cloud?.pos) return null;
      const pos = cloud.pos;
      const n = pos.length / 3;
      const idx = new Int32Array(n).fill(-1);
      const keys = new Map();
      const samples = [];
      let anySel = false;
      const vkey = (ix, iy, iz) => ((ix + 5000) * 10000 + (iy + 5000)) * 10000 + (iz + 5000);
      for (let i = 0; i < n; i++) {
        const x = pos[i * 3];
        const z = pos[i * 3 + 1];
        const y = -pos[i * 3 + 2];
        if (x < x0 || x > x1 || y < y0 || y > y1) continue;
        const key = vkey(Math.floor(x / step), Math.floor(y / step), Math.floor(z / step));
        let k = keys.get(key);
        if (k === undefined) {
          k = samples.length;
          keys.set(key, k);
          samples.push({ x, y, z, nx: 0, ny: 0, nz: 0, painted: false, wall: false });
        }
        idx[i] = k;
        // A voxel is painted if any point in it was.
        if (cloud.sel?.[i]) { samples[k].painted = true; anySel = true; }
      }
      cloud.vox = { idx, count: samples.length, keys, step, vkey };
      samples.selAware = anySel;
      return samples;
    },

    // Heat per voxel sample, 0..1, in the order voxelSamples returned them.
    setCloudHeat(heat) {
      if (!cloud?.points || !cloud.vox || heat?.length !== cloud.vox.count) return;
      const attr = cloud.points.geometry.getAttribute('aHeat');
      const { idx, keys, step, vkey } = cloud.vox;
      const pos = cloud.pos;
      // Blended between the voxel centres round each point, not the one it
      // falls in: voxels are 3 m and more, and one heat per voxel drew the
      // ground as a chequerboard of hard squares.
      for (let i = 0; i < idx.length; i++) {
        if (idx[i] < 0) { attr.array[i] = -1; continue; }
        const fx = pos[i * 3] / step - 0.5;
        const fy = -pos[i * 3 + 2] / step - 0.5;
        const fz = pos[i * 3 + 1] / step - 0.5;
        const ix = Math.floor(fx), iy = Math.floor(fy), iz = Math.floor(fz);
        const tx = fx - ix, ty = fy - iy, tz = fz - iz;
        let sum = 0, wsum = 0;
        for (let c = 0; c < 8; c++) {
          const k = keys.get(vkey(ix + (c & 1), iy + ((c >> 1) & 1), iz + (c >> 2)));
          if (k === undefined) continue;
          const w = ((c & 1) ? tx : 1 - tx) * (((c >> 1) & 1) ? ty : 1 - ty) * ((c >> 2) ? tz : 1 - tz);
          sum += w * heat[k];
          wsum += w;
        }
        attr.array[i] = wsum > 1e-6 ? sum / wsum : heat[idx[i]];
      }
      attr.needsUpdate = true;
      pointHeatOn.value = heatOn ? 1 : 0;
      render();
    },

    // Whether to draw what each camera is pointed at.
    setLooks(on) {
      looksOn = !!on;
      if (!renderer || !mission) return;
      buildMission();
      render();
    },

    // The saved plans drawn alongside the flight, as [{ name, mission }].
    setCapture(list) {
      capture = list ?? [];
      if (!renderer) return;
      buildCapture();
      render();
    },

    // The basemap the map on the left is showing, which is where this view's
    // every pixel comes from. Switching the picker re-drapes, because the two
    // panes showing different pictures of the same ground is the thing this
    // arrangement exists to prevent.
    //
    // Keyed on a generated URL rather than on the spec: groundSpec.url is built
    // fresh on every call, so comparing the functions would re-drape forever.
    async setGround(spec) {
      const was = groundSpec?.url?.(0, 0, 0) ?? null;
      groundSpec = spec ?? null;
      const now = groundSpec?.url?.(0, 0, 0) ?? null;
      if (was === now || !loaded || !renderer) return;
      // Both layers, the wide one and the patch in view. Swapped on the
      // material rather than by rebuilding the surface: buildSurface ends by
      // re-framing the camera, so re-draping through it threw away whatever
      // view you had orbited to -- for a change of basemap, which alters not
      // one vertex.
      const fail = (e) => { console.warn('re-drape failed:', e); return null; };
      const [wide, patch] = await Promise.all([
        basemapTexture(loaded.meta).catch(fail),
        basemapTexture(loaded.meta, loaded.orthoBox).catch(fail),
      ]);
      if (wide) {
        if (loaded.wide !== loaded.ortho) loaded.wide?.dispose?.();
        loaded.wide = wide.tex;
      }
      if (patch) setPatch(patch);
      cloudOrtho();
      render();
    },

    onStatus(fn) { onStatus = fn ?? (() => {}); },

    // What the mesh says about the flight, for the readout to judge. Reported
    // rather than returned, because it is answered when a tile arrives and not
    // when anybody asks.
    onMesh(fn) { onMesh = fn ?? (() => {}); },
    // The app's per-leg verdict (1 strike, 2 clear, 0 not judged), drawn in
    // collision mode wherever this view has not measured the ground itself.
    setVerdict(v) {
      outsideVerdict = v ?? null;
      if (collisionMode && !meshHazard && mission) { buildMission(); render(); }
    },

    // A level dragged in this view, and the end of that gesture.
    // Paint the flight by whether it can be flown rather than by what pass it
    // is. Rebuilt rather than recoloured, because the two pictures group the
    // legs differently: one by pass, one by verdict.
    // The clearance the flight check holds every leg to.
    setClearance(m) {
      clearM = Math.max(0, Number(m) || 0);
      if (renderer && mission && heights) { reportMesh(); render(); }
    },
    // Would this plan -- not necessarily the one drawn -- fly within `clr` of
    // anything the survey measured? For the app's search to rule a candidate
    // out before it is ever shown. Null without a survey loaded.
    checkFlight(m, clr = clearM) {
      return checkMesh(m, clr);
    },
    // The view's 1 m height grid (buildHeights over a mesh, heightsFromRaster
    // over the LiDAR) as a terrain-shaped grid -- row 0 north, in this view's
    // local metres -- for a painted wall or slope (js/terrain.js withBare).
    // Heights above the view's zero; `zero` is that zero above sea level where
    // it is known (the LiDAR), null over a mesh, whose heights are measured
    // from the lowest thing near home and were never in sea level at all.
    surfaceGrid() {
      const h = heights;
      if (!h?.max || !h.frame) return null;
      const z = new Float32Array(h.max.length);
      for (let i = 0; i < z.length; i++) z[i] = h.max[i] === -Infinity ? NaN : h.max[i];
      const fr = h.frame;
      const src = loaded;
      const mesh = meshMode;
      return { cols: h.nx, rows: h.nz, cell: 1, e0: h.x0, n0: -(h.z0 + h.nz), z,
        toGrid: (lat, lon) => { const l = fr.toLocal(lat, lon); return { east: l.x, north: l.y }; },
        fromGrid: (e, n) => fr.toLatLon(e, n),
        home: { lat: fr.lat0, lon: fr.lon0 }, zero: mesh ? null : h.datum,
        takeoff: (lat, lon) => takeoffLift(lat, lon, h, src, mesh),
        source: mesh ? 'mesh' : 'lidar', key: `${heightsVersion}` };
    },
    // The lowest a station may fly at a spot: the tallest survey cell within
    // `reach` metres, plus the clearance, in metres above the grid's datum --
    // for the planner's surfaceFloor. 0 off the grid or with none: the planner
    // then keeps its own heights, and the flight check still has the last word.
    floorAt(lat, lon, clr = clearM, reach = clr + 2) {
      if (!heights?.frame || loaded?.fromTerrain) return 0;
      const l = heights.frame.toLocal(lat, lon);
      const R = Math.ceil(reach / HCELL);
      let top = null;
      for (let dz = -R; dz <= R; dz++) {
        for (let dx = -R; dx <= R; dx++) {
          if (dx * dx + dz * dz > R * R) continue;
          const g = groundUnder(l.x + dx * HCELL, -l.y + dz * HCELL);
          if (g !== null && (top === null || g > top)) top = g;
        }
      }
      return top === null ? 0 : top + clr;
    },

    setCollision(on) {
      collisionMode = !!on;
      if (!renderer || !mission) return;
      buildMission();
      render();
    },
    onLevel(fn) { onLevel = fn ?? (() => {}); },
    onRadius(fn) { onRadius = fn ?? (() => {}); },
    onLevelDone(fn) { onLevelDone = fn ?? (() => {}); },

    heightsVersion: () => heightsVersion,

    // The lowest the rings can fly and still clear the mesh. Asked for by the
    // readout when somebody takes the offer, not computed speculatively.
    fitRings,

    // Where the ground comes from outside Poland: async ({ lat, lon, path })
    // -> a js/terrain.js grid, or null. See loadFromGround.
    setGroundSource(fn) { groundSource = fn ?? null; },

    // Where the camera is and what it is looking at -- for driving the view
    // from the console (window.__lidar) when checking it in a browser.
    debugCamera() {
      if (!camera || !controls) return null;
      return { pos: camera.position.toArray().map((v) => +v.toFixed(1)), target: controls.target.toArray().map((v) => +v.toFixed(1)),
        dist: +camera.position.distanceTo(controls.target).toFixed(1) };
    },

    // Opening the view is what fetches three.js, the surface and the photo. The
    // first time over new ground that is minutes, and the status says so.
    // Three grounds, tried in this order: the terrain grid outside Poland
    // (openTerrain), the photogrammetric mesh (openMesh), the LiDAR surface
    // (openLidar). Any of them failing is the flat photo, never an empty sky.
    async open() {
      boot();
      running = true;
      if (chipBox) chipBox.hidden = false;
      if (!frameOf()) { onStatus('Point the map at somewhere first.'); return; }
      // setMission fires on every replan, and a replan lands on every slider
      // tick, so without this a slow first load would be started a hundred
      // times over.
      if (opening) return;
      opening = true;
      const c = frameOf();
      inFlight?.abort?.();
      const ctl = new AbortController();
      inFlight = ctl;
      try {
        if (!inPoland(c.lat0, c.lon0)) {
          if (groundSource) await openTerrain(c);
          else await openFlat(c);
          return;
        }
        if (proj.name !== PUWG92_PROJ.name) { setProjection(PUWG92_PROJ); loaded = null; }
        if (await openMesh(c, ctl.signal)) return;
        await openLidar(c, ctl.signal);
      } catch (e) {
        onLoading(null);
        if (e.name !== 'AbortError') await openFlat(c, `the survey would not load (${e.message})`).catch(() => {});
      } finally {
        opening = false;
      }
    },

    // What the linked views exchange with the map: a place on the ground and how much
    // of it is in shot; the camera's height above the target is its own
    // business and is left alone.
    where() {
      if (!frameOf() || !controls) return null;
      const t = controls.target;
      const g = frameOf().toLatLon(t.x, -t.z);
      // Measured to the height the map is drawing, not to the ground, and
      // ACROSS rather than down: see lookAt, which is this in reverse.
      const dist = Math.max(1, camera.position.distanceTo(t) - lookHeight());
      // Whether the camera is looking roughly straight down. Only then does
      // its distance say how much ground is in shot; tilted towards the
      // horizon it is far from its target and sees a long strip, and a map
      // zoomed to that distance jumped out by a factor of several mid-orbit.
      const topDown = controls.getPolarAngle() < (25 * Math.PI) / 180;
      return { lat: g.lat, lon: g.lon, spanM: Math.max(20, 2 * dist * tanAcross()), topDown };
    },

    // Reproduce the map: straight down, north up, the same width of ground.
    //
    // It used to keep whatever angle you had already orbited to, on the
    // reasoning that a sync should not throw away a view you spent time
    // getting. That was the wrong call for what this button is for. The reason
    // to point the 3D at the map is to CHECK the two against each other, and
    // that only works if looking down gives you the map back -- same place,
    // same scale, same way up. An oblique view at the right centre cannot be
    // compared with anything.
    //
    // The nudge is not a fudge. Directly above the target, the up vector is
    // degenerate and the screen rotation is undefined; a thousandth of the
    // distance to the south puts OrbitControls at azimuth 0, where screen-up
    // works out as north, and tilts the camera by 0.06 of a degree.
    lookAt({ lat, lon, spanM }) {
      if (!frameOf() || !controls) return;
      const l = frameOf().toLocal(lat, lon);
      // Half the span subtends half the field of view, so this is the height
      // at which exactly spanM of ground is in shot -- PLUS the height of the
      // surface the map is actually showing.
      //
      // Without that term the two pictures cannot be compared, which is the
      // one thing this button is for. A map is orthographic and its scale is
      // the same everywhere; this camera is perspective, so a roof 23 m up is
      // magnified by dist / (dist - 23) against the ground beside it. At the
      // 81 m span Andrzej was comparing at, that is 1.42x -- and a tap 10 m
      // off-centre lands 4 m away from where the map puts it, which reads as
      // the marker being in the wrong place. Measured 1.4x off the screenshots
      // before this, against 1.42 predicted.
      //
      // Lifting the camera by the site's own height puts the SUBJECT's plane
      // at the requested span instead of the ground's. Roofs then line up and
      // the ground beside them is the thing that is slightly off, which is the
      // right way round: what you tapped is what you are comparing.
      // Measured from the GROUND at the target, not from this view's zero.
      // With no plan the zero is a corner of the loaded crop -- see the datum
      // in buildSurface -- and over Kielce's slopes the ground at the target
      // sat tens of metres under it, so the camera was that much too high
      // and the linked 3D showed about twice the map's width of ground.
      const base = groundNear(lat, lon) ?? 0;
      const dist = Math.max(20, (spanM / 2) / tanAcross()) + lookHeight();
      controls.target.set(l.x, base, -l.y);
      camera.position.set(l.x, base + dist, -l.y + dist * 0.001);
      controls.update();
      render();
    },

    // The chips are DOM over the canvas, so hiding the canvas does not hide
    // them: they hung over the flat view as a second, stale stack of heights
    // beside its own altitude scale.
    close() {
      running = false;
      if (chipBox) chipBox.hidden = true;
      inFlight?.abort?.();
      inFlight = null;
    },
    resize() { render(); },
    ready: () => Boolean(loaded),
  };
  return api;
}
