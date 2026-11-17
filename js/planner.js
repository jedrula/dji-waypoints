import { frame, distM, bearing } from './geo.js';
import { footprint, gsdCm, fov } from './camera.js';
import { footprintOf, bounds, centroid, circumradius, polygonArea, clipSegment, DEFAULT_SHAPE } from './shape.js';
import { checkObstacles, aabbGap, pathBounds } from './collide.js';
import { localPrisms, localOutline, ringWithin } from './prism.js';

// A 3DGS-oriented capture over the points you tapped. Three passes, in this order:
//   1. nadir grid         - metric backbone, gimbal -90
//   2. oblique cross grid - runs perpendicular to the nadir lines so the two
//                           together give obliques from four azimuths
//   3. perimeter orbit    - heading locked on the box centre, catches facades
//                           and the sky-facing sides the grids miss
//   4. surround ring      - the same ring flown with the camera pointing OUT,
//                           so the capture has a horizon and a world around it
//   5. context ring       - a TIGHT outward circle in the middle at the ceiling:
//                           360 degrees of skyline for two and a half minutes
// Gaussian splatting wants view diversity per surface point far more than it
// wants a perfect nadir block, which is why the oblique pass is on by default.

export const DEFAULTS = {
  altitude: 40,
  frontOverlap: 0.8,
  sideOverlap: 0.7,
  speed: 4,
  obliquePitch: -45,
  orbitPitch: null,      // null = aim at the box centre, derived from geometry
  nadir: true,
  oblique: true,
  orbit: true,
  orbitPad: 15,          // metres outside the box corners
  subjectClearance: 2,   // how far a dome stands off a thing, and off its neighbours
  // Rings per THING, not per site, and ONE of them: a single circle standing
  // above what you tapped and looking down at it. That is the simple known-good
  // pattern -- a grid for the ground, a circle above the thing for its sides --
  // and it is what the app opens with. More rings are an opt-in.
  //
  // It was three ("up, level, down"), then two, and the measurements are why it
  // is now one. Coverage as the scorer reports it, 3 m clearance, 2026-09-10:
  //
  //     one tap, 23 m tall      1 ring 93.9%   2 rings 100%   3 rings +0.0
  //     a 40 x 20 m block       1 ring 98.3%   2 rings 100%   3 rings +0.0
  //
  // Two is measurably better than one and three is not measurably better than
  // two -- but two costs 60% more flying than one for those few points, and a
  // first plan is worth more simple than complete. The picker goes to five.
  orbitRings: 1,
  // Where the LOWEST ring sits, in metres AGL. null spreads from half the set
  // altitude, which is an arbitrary anchor that happens to look reasonable. A
  // number here is the honest version: the height of the tallest thing under
  // the ring plus the clearance you are willing to fly at, so the low ring
  // skims the site rather than guessing at it.
  // One high ring with the whole site in every frame. Emitted only where the
  // detail passes do not already manage it, which over a tall subject they do.
  establish: true,
  surround: true,        // outward-facing ring: the landscape, not the subject
  surroundRings: 1,      // >1 adds vertical parallax on whatever stands nearby
  // A tight outward circle in the MIDDLE, at the ceiling: the horizon and the
  // city the site sits in. On this lens at 80% front overlap that is 26
  // stations, 52 frames and 120 m of flying -- two and a half minutes, the
  // cheapest pass here -- but not free when the battery binds: on a 200 x 150 m
  // site auto-fit keeps it and pays 93 m -> 120 m of altitude for it, a 29%
  // worse GSD across the whole capture. That is the deliberate ordering, not an
  // oversight; the ladder gives it up only when nothing else will fit.
  context: true,
  transect: false,       // crossing lines THROUGH the site, camera side-on
  // Cross passes default to ONE height. Multi-level was built and measured:
  // on its own it helps (45 -> 54% coverage over three levels), but alongside a
  // multi-ring orbit it is redundant, because the low ring already supplies the
  // near-horizontal low look. Low-wall coverage measured 85% with either one or
  // two cross-pass levels. Height diversity belongs to the rings.
  transectLevels: 1,
  transectSpacingScale: 1,
  // Per-level height overrides, written by dragging a level in the 3D view.
  // null, or a list whose length no longer matches the ring/level count, falls
  // back to the derived spread -- so changing the ring count, or moving the
  // altitude slider, quietly discards heights that no longer mean anything.
  orbitHeights: null,
  transectHeights: null,
  // How far the domes stand off what they orbit, in metres, MEASURED FROM THE
  // CAMERA'S OWN FRAMING DISTANCE -- so zero is "far enough back to fit the
  // thing in the frame", negative is tighter and positive is wider. There is a
  // slider for it and a shift-drag on the ring itself in the 3D view.
  //
  // It cannot pull a ring inside `span / 2 + clearance + 2` -- see objectPass,
  // where that floor is a Math.max and this term is only one of its arguments
  // -- so it can crop the framing margin but never the clearance.
  orbitStandoff: 0,
  // Height of what you are capturing; the orbit aims at its middle, not at the
  // ground under it. Defaults to 3 m because almost everything worth splatting
  // has height -- play equipment, cars, walls, hedges, people-sized things --
  // and assuming flat ground is the unusual case, not the common one. Set it to
  // 0 for genuinely flat terrain.
  subjectHeight: 3,
  // Where the aircraft takes off from, and how high it should be before it
  // sets out for the first waypoint. Without this, `flyToWaylineMode: safely`
  // climbs to the mission's own security height -- which for a dome is 20 m --
  // and then flies a STRAIGHT LINE to waypoint one. It does not path-plan, and
  // obstacle avoidance during a waypoint mission only brakes, so a tree on that
  // line is a dead mission at best.
  //
  // Measured over Park Staszica: from the middle clearing, the line to the
  // fountain dome passes a 19 m tree group with the aircraft at 20 m. One metre.
  // No takeoff point in the park fixes it -- the trees sit between that clearing
  // and everywhere else -- so the fix is height, and height is something the
  // mission can carry rather than something the pilot has to remember.
  //
  // `{ lat, lon, alt }`: two transit waypoints get prepended, one over the
  // takeoff point and one over the subject, both at `alt`, both taking no
  // photo. The capture itself is untouched -- this is the approach, not the
  // flight, and lifting the rings to clear a tree on the way in would be
  // solving the wrong problem.
  approachFrom: null,
  approachSpeed: 8,
  // `(lat, lon) => metres`: the lowest the aircraft may fly at that spot, from
  // the survey (the tallest thing within the clearance, plus the clearance),
  // or null without one. Each ring station and grid shot rises to it where it
  // has to -- over the arc a tree stands on, not round the whole ring. See
  // objectPass: before this, a ring round a 3 m playground was lifted whole
  // to 19 m because one arc of it passed a crown.
  surfaceFloor: null,
  photoMode: 'waypoint', // 'waypoint' | 'interval'
  shotsPerStop: 1,       // 1 = single frame; >1 = gimbal pitch fan at the stop
  shotSpread: 20,        // degrees between frames in the fan
  usableFlightMin: 18,
};

// Rotating the camera about its own optical centre adds no parallax and no new
// viewing direction per surface point -- what it adds is vertical coverage: at
// one stop you catch the roofline, the wall and the ground instead of a slice.
// Clamped to the gimbal's real travel, and widened on whichever side has room
// so a nadir stop still yields distinct angles.
export function fanPitches(pitch, n, spread, cam) {
  if (n <= 1) return [pitch];
  const lo = cam.minGimbalPitch;
  const hi = cam.maxGimbalPitch;
  const out = [];
  const push = (v) => {
    // Rounded to 0.1 for the same reason the orbit's own pitch is: the XML
    // writes one decimal, so an unrounded angle means the planner, the UI and
    // the file disagree about what was shot.
    const c = Math.round(Math.max(lo, Math.min(hi, v)) * 10) / 10;
    if (!out.some((x) => Math.abs(x - c) < 0.5)) out.push(c);
  };
  const half = (n - 1) / 2;
  for (let k = -half; k <= half; k++) push(pitch + k * spread);
  // Clamping can collapse the fan (a -90 nadir has no room below); keep
  // widening upward, then downward, until we have n distinct angles.
  let step = 1;
  while (out.length < n && step < 12) {
    push(pitch + (half + step) * spread);
    if (out.length < n) push(pitch - (half + step) * spread);
    step++;
  }
  return out.sort((a, b) => a - b).slice(0, n);
}

// Lines are laid across the footprint's bounding box and then cut down to the
// footprint itself. Cutting the LINE rather than dropping shots off a fixed
// lattice is what keeps the spacing right either way, and it puts a shot on
// each cut end -- the edge of the thing you tapped, where overlap is thinnest.
function gridPass(g) {
  const { halfCross, halfAlong, sideSpacing, fwdSpacing, axis, f, clip } = g;
  const nLines = Math.max(2, Math.ceil((2 * halfCross) / sideSpacing) + 1);
  const dCross = (2 * halfCross) / (nLines - 1);
  const at = (c, a) => (axis === 'NS' ? { x: c, y: a } : { x: a, y: c });
  const along = (q) => (axis === 'NS' ? q.y : q.x);

  const pts = [];
  let flown = 0;          // lines that survived the clip, and so drive the serpentine
  let shotTotal = 0;
  for (let i = 0; i < nLines; i++) {
    const c = -halfCross + i * dCross;
    let a0 = -halfAlong;
    let a1 = halfAlong;
    if (clip) {
      const seg = clipSegment(clip, at(c, -halfAlong), at(c, halfAlong));
      if (!seg) continue;                     // this line misses the footprint
      a0 = Math.min(along(seg[0]), along(seg[1]));
      a1 = Math.max(along(seg[0]), along(seg[1]));
    }
    const span = a1 - a0;
    // A line that only grazes a corner is one photo, not two on top of each other.
    const nShots = span < 0.5 ? 1 : Math.max(2, Math.ceil(span / fwdSpacing) + 1);
    const dAlong = nShots > 1 ? span / (nShots - 1) : 0;
    for (let j = 0; j < nShots; j++) {
      const k = flown % 2 === 0 ? j : nShots - 1 - j;   // serpentine
      const q = at(c, a0 + k * dAlong);
      const ll = f.toLatLon(q.x, q.y);
      pts.push({
        ...ll,
        // A shot over a crown or a roof rises clear of it; the rest of the
        // line keeps the altitude its ground resolution was planned at.
        alt: g.floor ? Math.max(g.alt, g.floor(ll.lat, ll.lon)) : g.alt,
        pitch: g.pitch,
        heading: { mode: 'followWayline' },
        photo: true,
        pass: g.pass,
        lineStart: j === 0,
      });
    }
    flown++;
    shotTotal += nShots;
  }
  return {
    pts,
    nLines: flown,
    dCross,
    nShots: flown ? Math.round(shotTotal / flown) : 0,
    dAlong: fwdSpacing,
  };
}

// Every tall thing on the site, in one list, in local metres.
//
// This is the single rule, and it has to be single: the things flown around and
// the things scored must be the same things, or the plan optimises for a site
// the score is not measuring.
//
// Three or more capture taps with an outline between them are ONE thing -- the
// footprint you drew -- not one thing per tap. Get that wrong and it shows up
// twice over: the flight puts a dome around each corner of a building, and the
// scorer models four pillars whose inward faces nothing can ever see.
//
// Obstacles are separate things, each its own. You marked them individually
// because they are individual, and flying round them is what photographs them.
// Taps split into things, by looking for a gap out of scale with the rest.
//
// Eight taps round two buildings and eight taps round one H-shaped building are
// the same point pattern -- nothing intrinsic separates them, and the corners of
// a single 30 x 20 m building are 36 m apart, so no fixed distance can. What
// does separate them is a gap that is out of proportion to the ones beside it.
//
// So: connect every tap to its nearest neighbour until all are joined (a
// minimum spanning tree), then cut any link much longer than the typical one.
// Corners of one building give links of a similar length and nothing is cut;
// two buildings forty metres apart give one link twice the length of any other,
// and it goes. Adaptive rather than a magic distance, so it works at the scale
// of a shed and the scale of a terrace.
const GAP_FACTOR = 1.8;

function clusterTaps(taps) {
  if (taps.length < 3) return taps.map((t) => [t]);

  // Prim's, keeping each accepted edge so the lengths can be judged together.
  const inTree = [0];
  const rest = taps.map((_, i) => i).slice(1);
  const edges = [];
  while (rest.length) {
    let best = { d: Infinity };
    for (const a of inTree) {
      for (let k = 0; k < rest.length; k++) {
        const b = rest[k];
        const d = Math.hypot(taps[a].x - taps[b].x, taps[a].y - taps[b].y);
        if (d < best.d) best = { d, a, b, k };
      }
    }
    edges.push({ a: best.a, b: best.b, d: best.d });
    inTree.push(best.b);
    rest.splice(best.k, 1);
  }

  const sorted = [...edges].map((e) => e.d).sort((m, n) => m - n);
  const median = sorted[Math.floor(sorted.length / 2)];

  // A long gap is not enough on its own: the four corners of ONE long
  // building have one too. 16 x 60 m gives links of 16, 16 and 60, the 60 is
  // 3.7x the median, and it was cut -- two 16 m things at the ends, the 40 m
  // of building between them neither orbited nor AVOIDED (hazardsOf groups
  // the same way), and in simulation 16 of 160 ring cameras stood inside the
  // block (sim3dgs facade_ab, 2026-11-14). A cut that leaves two taps on one
  // side is that case: two taps outline no building, they are one edge of
  // it. So such a cut is refused and the pieces stay one thing -- a bigger
  // ring round both, which errs safe. Two buildings tapped at their corners
  // leave three or more a side and still split; a single tap is a thing of
  // its own and splits too. Longest first, so each cut is judged against the
  // tree the longer cuts have already left.
  const cut = new Set();
  const sideOf = (e) => {
    // Taps reachable from e.a without e or anything already cut.
    const seen = new Set([e.a]);
    const stack = [e.a];
    while (stack.length) {
      const i = stack.pop();
      for (const o of edges) {
        if (o === e || cut.has(o)) continue;
        const j = o.a === i ? o.b : o.b === i ? o.a : null;
        if (j !== null && !seen.has(j)) { seen.add(j); stack.push(j); }
      }
    }
    return seen.size;
  };
  const sizeOfComponent = (e) => {
    // The component e currently sits in, counted the same way.
    const seen = new Set([e.a]);
    const stack = [e.a];
    while (stack.length) {
      const i = stack.pop();
      for (const o of edges) {
        if (cut.has(o)) continue;
        const j = o.a === i ? o.b : o.b === i ? o.a : null;
        if (j !== null && !seen.has(j)) { seen.add(j); stack.push(j); }
      }
    }
    return seen.size;
  };
  for (const e of [...edges].sort((m, n) => n.d - m.d)) {
    if (e.d <= median * GAP_FACTOR) break;
    const a = sideOf(e);
    const b = sizeOfComponent(e) - a;
    if (a !== 2 && b !== 2) cut.add(e);
  }
  const keep = edges.filter((e) => !cut.has(e));

  // Union-find over the links that survived.
  const parent = taps.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (const e of keep) parent[find(e.a)] = find(e.b);
  const groups = new Map();
  taps.forEach((t, i) => {
    const r = find(i);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(t);
  });
  return [...groups.values()];
}

// Two questions, two answers, and conflating them was a safety bug.
//
// "What do I orbit and score" excludes anything imported from a map: eighty
// street trees are eighty domes and no battery, and you did not ask for any of
// them. "What must I not hit" excludes nothing -- and when those were the same
// list, the domes stopped knowing that the imported buildings were there and
// flew through them at three metres.
export function hazardsOf(local, hull, avoid = [], f) {
  return subjectsOf(local, hull, avoid, f, { all: true });
}

export function subjectsOf(local, hull, avoid = [], f, { all = false } = {}) {
  const out = [];
  const tallTaps = local.filter((q) => (q.height ?? 0) > 0.5);

  if (tallTaps.length && hull && hull.length >= 3 && polygonArea(hull) > 1) {
    // The footprint stays the hull -- you outlined that area and the grids
    // cover it, yard included. What gets a dome, and what the scorer measures,
    // is each THING inside it.
    for (const group of clusterTaps(tallTaps)) {
      const b = bounds(group);
      out.push({
        x: (b.x0 + b.x1) / 2,
        y: (b.y0 + b.y1) / 2,
        // Two spans, because a footprint has two dimensions and squaring it off
        // is a lie about a long thing: an 80 x 16 m building modelled as
        // 80 x 80 m has the scorer grading the ground beside it as facade.
        spanX: Math.max(b.x1 - b.x0, 1),
        spanY: Math.max(b.y1 - b.y0, 1),
        // The scalar is what the RING answers to: it has to stand outside the
        // whole thing, so it is the larger of the two.
        span: Math.max(b.x1 - b.x0, b.y1 - b.y0, 1),
        height: Math.max(...group.map((q) => q.height)),
        kind: 'capture',
      });
    }
  } else {
    // One or two taps outline nothing, so each is a small thing of its own.
    for (const q of tallTaps) {
      out.push({ x: q.x, y: q.y, span: SUBJECT_SPAN, spanX: SUBJECT_SPAN, spanY: SUBJECT_SPAN,
        height: q.height, kind: 'capture' });
    }
  }

  for (const o of avoid) {
    if ((o.height ?? 0) <= 0.5) continue;
    const span = o.span ?? SUBJECT_SPAN;
    // Imported from a map rather than tapped: still something to fly around,
    // never something to fly around FOR.
    if (!all && o.capture === false) continue;
    out.push({
      ...f.toLocal(o.lat, o.lon),
      span,
      spanX: o.spanX ?? span,
      spanY: o.spanY ?? span,
      // Its whole outline and the box round it, when it has one. `span` still
      // says how far out an orbit must stand; this says where that orbit has to
      // climb. Not cut into convex pieces: nothing here runs a search that
      // needs convexity, and cutting an outline up per candidate plan was
      // seconds of the auto-fit search's time.
      outline: localOutline(o, f),
      height: o.height,
      kind: 'obstacle',
    });
  }
  return out;
}

// One dome around ONE thing.
//
// The perimeter orbit this replaces was a SITE-shaped answer: a single ring at
// a single radius around everything, which gives a 3 m wall and a 20 m tower
// exactly the same treatment and spends most of its length over the grass
// between them. What a reconstruction wants is angular diversity per surface,
// and that is a thing-shaped question -- so every tall thing you tapped gets
// its own ring, sized to itself.
//
// Obstacles are tall things too. You marked them so the aircraft would go
// round them, and going round them is precisely the flight that photographs
// them, so they are subjects here as well: one tap does both jobs.
// How wide a tapped thing is assumed to be when nothing says otherwise. A tap
// says where and how tall, not how wide; a genuinely wide thing is several taps.
export const SUBJECT_SPAN = 6;

const FILL = 1.35;              // leave a margin around the thing in frame
const ESTABLISH_MARGIN = 1.1;   // the establishing ring only has to CONTAIN the site
const MIN_PER_RING_OBJ = 12;    // every 30 deg, the floor for a small thing
const MAX_PER_RING_OBJ = 32;    // every 11 deg, past which frames stop earning

function objectPass(g) {
  const { subject, others = [], f, cam, frontOverlap, rings, clearance, pitchOverride,
    pinned = null, standoff = 0, surfaceFloor = null } = g;
  const { x: cx, y: cy, height: H, span } = subject;
  const aimZ = H / 2;

  // Far enough back to frame the thing's HEIGHT, and never closer than its own
  // footprint plus whatever clearance the flight is being held to.
  //
  // Framing the whole WIDTH is the tempting version and it is wrong: it asks to
  // fit the entire footprint in one frame, so a 200 m site three metres tall
  // gets a 260 m standoff, resolves nothing, and costs a ring the size of the
  // county. Width is covered by going around; only height has to fit the frame,
  // and the span term already keeps the ring outside the thing.
  const view = fov(cam);
  const framing = (H / 2) / Math.tan(view.v / 2) * FILL;
  // `standoff` is the ring pulled in or pushed out by hand, and it applies to
  // the FRAMING term only. The footprint-plus-clearance floor and the 3 m floor
  // are the other two arguments of the same Math.max, so pulling in gives up
  // framing margin first and stops dead at the clearance: over a 20 m subject
  // of 6 m span with 2 m clearance, framing is 25.0 m and the floor is 7.0 m,
  // so it can take 18.0 m of margin and not the nineteenth. Losing framing
  // margin costs a subject that no longer fits one frame, which is a worse
  // photograph; losing clearance costs the aircraft.
  const r = Math.max(span / 2 + clearance + 2, framing + standoff, 3);

  // Heights from just above the ground to over the top, so the thing is seen
  // looking up, level and down. One ring means the level one.
  //
  // The low ring is the one that has to be argued with. Sized off this thing
  // alone it is a route that flies at 2 m around a bush standing next to a
  // twenty metre tree -- so anything else the ring would pass near raises the
  // floor. Only things it would actually pass near: a tall thing on the far
  // side of the site is not in the way, and letting it lift every ring would
  // throw away the low views that are the whole point of flying one.
  // How low the flight may be AT ONE PLACE, given what stands near that place.
  //
  // Lifting the whole ring instead is the obvious version and it throws the
  // dome away: a five metre post thirty metres from a nineteen metre tree
  // ended up orbited from twenty-four metres, looking almost straight down at
  // something five metres tall. The tree is only near one arc of that ring.
  // So the ring stays a closed loop and rises over the obstacle where it has
  // to, like flying over a hedge, and keeps its low viewpoints everywhere else.
  // Every station of every ring of this dome lies within r of the subject --
  // rings PULL IN as they rise, they never bulge out -- so a neighbour whose own
  // box is further than that from the centre cannot be near any of them, and
  // can be dropped once instead of dismissed at every station. With a city
  // block imported this is a handful of neighbours per orbit instead of ninety.
  //
  // Only the outer bound. Dropping what sits well INSIDE the ring looks just as
  // safe and is not: the highest ring can pull in to little more than the
  // subject's own span, so it passes much closer to the middle than r does.
  const reach = r + clearance;
  const inReach = others.filter((o) => {
    const bx = o.outline ? o.outline.min.x : o.x - (o.spanX ?? o.span) / 2;
    const bX = o.outline ? o.outline.max.x : o.x + (o.spanX ?? o.span) / 2;
    const by = o.outline ? o.outline.min.y : o.y - (o.spanY ?? o.span) / 2;
    const bY = o.outline ? o.outline.max.y : o.y + (o.spanY ?? o.span) / 2;
    // How near the box gets to the centre of the rings.
    const nx = Math.max(bx - cx, 0, cx - bX);
    const ny = Math.max(by - cy, 0, cy - bY);
    return Math.hypot(nx, ny) <= reach;
  });

  // Called for every point of every orbit, so the cheap question comes first:
  // almost nothing is ever within the clearance of anything. An outline is
  // asked about at all only once its own box says the point is close enough to
  // be worth asking -- without that, one city block of import turned the
  // altitude search into 37 seconds of edge distances.
  const floorAt = (x, y) => {
    let z = 0;
    for (const o of inReach) {
      if (o.outline) {
        const { min, max, ring } = o.outline;
        if (x < min.x - clearance || x > max.x + clearance
            || y < min.y - clearance || y > max.y + clearance) continue;
        // The outline, so an orbit climbs over the arc the thing actually
        // stands under rather than the arc its bounding box covers.
        if (ringWithin({ x, y }, ring, clearance)) z = Math.max(z, o.height + clearance);
        continue;
      }
      const gap = Math.hypot(Math.max(Math.abs(x - o.x) - (o.spanX ?? o.span) / 2, 0),
                             Math.max(Math.abs(y - o.y) - (o.spanY ?? o.span) / 2, 0));
      if (gap < clearance) z = Math.max(z, o.height + clearance);
    }
    return z;
  };
  const lowZ = Math.max(2, Math.min(H * 0.35, H - 0.5));
  const highZ = Math.max(lowZ + 1, H + Math.max(2, H * 0.35));
  // Rings only earn their place if they see the thing from genuinely different
  // elevations. Squeezed between a floor raised by a neighbour and the top of a
  // short thing, three of them land within a metre of each other and cost three
  // times the flying for one viewpoint -- so below a couple of metres of spread
  // it is honestly one ring.
  const spread = highZ - lowZ;
  const useRings = rings <= 1 || spread < 2 ? 1 : rings;
  // ONE ring flies ABOVE the thing, not level with the middle of it.
  //
  // It used to sit at aimZ, the subject's own half-height, which is the best
  // single elevation for a facade and a poor one for everything else: from
  // level with the middle of a building you cannot see its roof at all, and
  // the picture you get of a tapped point is a horizontal slice through it.
  // Above the top, aimed down at the middle, one circle sees the roof, the
  // upper walls and the ground around it -- over a 23 m subject that is 31 m
  // up at a 34 degree tilt. It is the pattern anyone would fly by hand.
  const derived = useRings === 1
    ? [highZ]
    : Array.from({ length: useRings }, (_, k) => lowZ + (spread * k) / (useRings - 1));

  // Heights dragged in the 3D view win over the derived spread, the same way
  // p.transectHeights already wins for the cross levels.
  //
  // `p.orbitHeights` existed as a parameter, was carried in the plan code, and
  // was never read here -- so dragging a ring pinned a number the planner then
  // ignored. Only when the count still matches: change the ring count and the
  // old list means nothing, which is what the note on DEFAULTS already said.
  //
  // Floored at lowZ, because that is the height at which the ring already
  // stands clear of the thing it orbits and its neighbours; a ring dragged
  // below it would be dragged into a building. Nothing caps it -- moving a ring
  // UP is the whole point, and it is how you climb out of a street.
  const heights = pinned?.length === derived.length
    ? pinned.map((z) => Math.max(lowZ, z))
    : derived;

  // A dome rather than a cylinder: each ring pulls in as it rises so the slant
  // range stays constant, which keeps framing and ground resolution even.
  //
  // Measured from the LOWEST ring, not from heights[0]. The derived spread is
  // ascending so the two were the same thing -- until a ring was dragged, and
  // a pinned list is in whatever order the chips wrote it. Over a 3 m subject
  // with one ring pinned at 74 m, heights[0] made the slant 75 m and the other
  // two rings ballooned to 70 and 74 m of radius: a 150 m circle round a bush,
  // which is what Andrzej was looking at when he asked whether these were sane
  // defaults. They were not defaults at all. Off the lowest ring, the same
  // three heights give 21, 20 and 20 m.
  // ONE ring is the exception, and it is the default: it flies over the thing
  // rather than beside it, so `r` is its SLANT range and not its radius.
  //
  // `r` is the distance at which the subject's height fills the frame, and the
  // camera is looking DOWN it -- so putting the ring at radius r and then
  // lifting it left the real distance at hypot(r, rise), which over a 24 m
  // subject is 36 m where 30 was wanted: a 60 m circle round a 15 m building,
  // with the building small in the middle of every frame. Solving for radius
  // instead gives 22 m, the slant comes out at the 30 m that was asked for, and
  // the ground sample improves by 17% for a shorter flight.
  const slant = useRings === 1
    ? r
    : Math.hypot(r, Math.max(0.5, Math.min(...heights) - aimZ));
  const centre = f.toLatLon(cx, cy);
  const pts = [];
  const radii = [];

  for (let ri = 0; ri < heights.length; ri++) {
    const h = heights[ri];
    const rise = h - aimZ;
    // Every ring, including the single one, pulls in to hold that slant -- and
    // never inside the thing itself.
    const ringR = Math.max(span / 2 + clearance + 1,
      Math.sqrt(Math.max(9, slant * slant - rise * rise)));
    radii.push(ringR);
    // Spacing comes from the slant range to the thing, not from height above
    // the ground: the camera is aimed sideways at it.
    const range = Math.hypot(ringR, rise);
    const frameWidth = 2 * range * Math.tan(view.h / 2);
    const step = Math.max(0.4, frameWidth * (1 - frontOverlap));
    const n = Math.max(MIN_PER_RING_OBJ, Math.min(MAX_PER_RING_OBJ,
      Math.ceil((2 * Math.PI * ringR) / step)));
    for (let i = 0; i < n; i++) {
      // Offset alternate rings by half a step so they do not stack identically.
      const ang = (2 * Math.PI * (i + (ri % 2) * 0.5)) / n;
      const px = cx + ringR * Math.sin(ang);
      const py = cy + ringR * Math.cos(ang);
      // Where something stands beside the ring, this station alone goes over it
      // -- the mapped obstacles, and the survey where there is one.
      const ll = f.toLatLon(px, py);
      const z = Math.max(h, floorAt(px, py), surfaceFloor ? surfaceFloor(ll.lat, ll.lon) : 0);
      // Aim from the height actually flown, or a lifted station keeps the tilt
      // of the height it was lifted from and points past the thing.
      const aimed = -(Math.atan2(z - aimZ, ringR) * 180) / Math.PI;
      pts.push({
        ...f.toLatLon(px, py),
        alt: z,
        pitch: pitchOverride ?? Math.round(
          Math.max(cam.minGimbalPitch, Math.min(cam.maxGimbalPitch, aimed)) * 10,
        ) / 10,
        heading: { mode: 'towardPOI', poi: centre },
        photo: true,
        pass: 'orbit',
        lineStart: i === 0,
      });
    }
  }
  // `r` is the framing distance the rings hold as a SLANT; `radii` is how wide
  // the circles actually are, which is the number you see on the map and the
  // one the readout quotes.
  return { pts, r, radii, heights, top: highZ };
}


// The tight ring: inside the footprint at 0.3 of its span, a clearance above
// the thing, each station lifted to the survey's floor beside it (the same
// hop over a crown the dome makes), camera aimed at the middle. Closer than
// the dome by the whole span -- the close-up the dome cannot give.
function tightRing({ subject, f, cam, frontOverlap, clearance, surfaceFloor }) {
  const { x: cx, y: cy, height: H, span } = subject;
  const aimZ = H / 2;
  const radius = Math.max(3, span * 0.3);
  const base = H + clearance;
  const view = fov(cam);
  const range = Math.hypot(radius, base - aimZ);
  const step = Math.max(0.4, 2 * range * Math.tan(view.h / 2) * (1 - frontOverlap));
  const n = Math.max(MIN_PER_RING_OBJ, Math.min(24, Math.ceil((2 * Math.PI * radius) / step)));
  const centre = f.toLatLon(cx, cy);
  const pts = [];
  for (let i = 0; i < n; i++) {
    const ang = (2 * Math.PI * i) / n;
    const px = cx + radius * Math.sin(ang);
    const py = cy + radius * Math.cos(ang);
    const ll = f.toLatLon(px, py);
    const z = Math.max(base, surfaceFloor(ll.lat, ll.lon));
    const aimed = -(Math.atan2(z - aimZ, radius) * 180) / Math.PI;
    pts.push({
      ...ll,
      alt: z,
      pitch: Math.round(Math.max(cam.minGimbalPitch, Math.min(cam.maxGimbalPitch, aimed)) * 10) / 10,
      heading: { mode: 'towardPOI', poi: centre },
      photo: true,
      pass: 'tight',
      lineStart: i === 0,
    });
  }
  return pts;
}

// The same ring, flown with the camera pointing AWAY from the middle. Every
// other pass here photographs the box; nothing photographs what is around it,
// so a splat trained on them is a subject floating in a void -- no horizon, no
// depth behind it, and nothing at any distance to place it against. Which is
// also why the result has no sense of perspective: perspective is what the
// background gives you.
//
// Where the depth out here comes from is worth being clear about. Two stations
// on opposite sides of the ring look outward along opposite azimuths and share
// no view at all, so this pass alone triangulates almost nothing far away -- it
// is a wide panorama with a little parallax between neighbours. The long
// baseline comes from the INWARD orbit: an orbit frame looks over the box at
// the landscape beyond it, from the far side of the same ring, which both
// triangulates that landscape and keeps the two image sets connected in SfM.
// The pass is worth much more with the orbit on than without it.

// The establishing orbit: one ring far enough out that the WHOLE site is in
// every frame.
//
// Volugraph's capture SOP opens all three of its flight patterns with the same
// sentence -- "fly at a distance where the entire site can be seen at once" --
// and names the opposite as its first failure mode: "camera view not showing
// the full location in frame". Measured against this planner, sites up to
// about a hundred metres across already satisfy it by accident, because a
// detail ring round a tall thing stands well back. A 150 m site never does,
// and a 200 m one is not close.
//
// This does not replace the detail rings and must not be confused with them.
// Framing the whole width for DETAIL is the wrong trade and the objectPass
// comment says why: a 200 m site three metres tall would get a 260 m standoff
// and resolve nothing. The two passes want opposite things, so they are two
// passes. This one is cheap -- twenty-odd frames -- and what it buys is the
// long tie-in that lets a reconstruction agree with itself across the whole
// site rather than solving each end separately.
function establishPass(g) {
  const { halfX, halfY, subjectHeight, f, cam, frontOverlap, ceiling = 120, minAlt, outside = 0 } = g;
  const view = fov(cam);
  const diag = 2 * Math.hypot(halfX, halfY);
  const aimZ = (subjectHeight ?? 0) / 2;

  // Far enough that the diagonal fits across the frame. FILL is the detail
  // rings' margin and it is the wrong one here: it exists so a subject is not
  // clipped by a frame meant to resolve it, and this frame only has to CONTAIN
  // the site. A tenth is enough to keep the corners off the edge, and on a
  // 150 m site the difference between a tenth and a third is a minute of
  // flying -- which decides whether the ring survives one battery at all.
  const range = (diag * ESTABLISH_MARGIN) / (2 * Math.tan(view.h / 2));
  // Looking down at about forty degrees: steep enough to see into the site
  // rather than across it, shallow enough to keep the far side from stacking
  // up behind the near side. Where that would exceed the ceiling, the ring
  // flies at the ceiling and moves out instead, which is the same picture from
  // a shallower angle.
  const wanted = aimZ + range * Math.sin((40 * Math.PI) / 180);
  const alt = Math.max(minAlt ?? 0, Math.min(ceiling, wanted));
  const rise = Math.max(1, alt - aimZ);
  const r = Math.max(outside, Math.hypot(halfX, halfY) + 5, Math.sqrt(Math.max(1, range * range - rise * rise)));

  const frameW = 2 * Math.hypot(r, rise) * Math.tan(view.h / 2);
  const step = Math.max(1, frameW * (1 - frontOverlap));
  const n = Math.max(10, Math.min(28, Math.ceil((2 * Math.PI * r) / step)));

  const centre = f.toLatLon(0, 0);
  const pitch = Math.round(Math.max(cam.minGimbalPitch, Math.min(cam.maxGimbalPitch,
    -((Math.atan2(rise, r) * 180) / Math.PI))) * 10) / 10;

  const pts = [];
  for (let i = 0; i < n; i++) {
    const ang = (2 * Math.PI * i) / n;
    pts.push({
      ...f.toLatLon(r * Math.sin(ang), r * Math.cos(ang)),
      alt, pitch,
      heading: { mode: 'towardPOI', poi: centre },
      photo: true,
      pass: 'establish',
      lineStart: i === 0,
    });
  }
  // `covers` is the honest bit: past a certain size the whole site cannot be
  // framed from under the ceiling at all, and the plan should say so rather
  // than fly a ring that half does it.
  return { pts, r, alt, n, frameW, diag, covers: frameW >= diag };
}

// How to go round facing OUT. Two passes do it -- the surround ring at the
// perimeter and the context ring in the middle -- and they have to agree about
// where the horizon is, or their frames do not stitch to each other.
//
// Facing outward, a frame covers an ANGLE rather than a patch of ground, so the
// spacing that matters is the yaw step between stations and nothing about the
// range. Bounded either side: below 12 stations consecutive frames stop
// overlapping enough to match, above 36 they are near-duplicates costing
// waypoints the subject passes spend better.
//
// The tilt puts the top of the frame just above the horizon: everything below
// it is landscape, and the horizon line -- the strongest feature anywhere out
// here -- stays in shot. It also keeps the sky OUT, which is not decoration:
// 3DGS reliably spends its largest gaussians on a big untextured region, and
// those are the floaters. This is a camera angle, not a geometry problem: the
// horizon is at eye level from 5 m and from 100 m alike, so unlike every other
// pitch in this file it does not depend on the altitude. What it does depend on
// is the lens, and a wider one would tilt further down.
const SKY_MARGIN = 4;

function outwardRing(cam, frontOverlap) {
  const stepDeg = ((fov(cam).h * 180) / Math.PI) * (1 - frontOverlap);
  const n = Math.max(12, Math.min(36, Math.ceil(360 / Math.max(2, stepDeg))));
  const pitch = Math.round(Math.max(cam.minGimbalPitch, Math.min(cam.maxGimbalPitch,
    -((fov(cam).v * 90) / Math.PI - SKY_MARGIN))) * 10) / 10;
  return { n, pitch };
}

function surroundPass(g) {
  const { halfX, halfY, pad, f, alt, rings, cam, frontOverlap } = g;
  const r = Math.max(3, (g.reach ?? Math.hypot(halfX, halfY)) + pad);
  const { n, pitch } = outwardRing(cam, frontOverlap);

  // Extra rings sit BELOW the set altitude, same spread as the orbit. Height
  // buys much less here than it does on the subject -- the far field looks the
  // same from either -- but it does give vertical parallax on what stands just
  // outside the ring, which is exactly the mid-distance stuff a splat renders
  // worst.
  const heights = rings <= 1
    ? [alt]
    : Array.from({ length: rings }, (_, k) => alt * (0.5 + (0.5 * k) / (rings - 1)));

  const pts = [];
  for (let ri = 0; ri < heights.length; ri++) {
    for (let i = 0; i < n; i++) {
      // Half-step offset between rings, so a second ring is not the first one
      // photographed twice.
      const angDeg = (360 * (i + (ri % 2) * 0.5)) / n;
      const ang = (angDeg * Math.PI) / 180;
      pts.push({
        ...f.toLatLon(r * Math.sin(ang), r * Math.cos(ang)),
        alt: heights[ri],
        pitch,
        // No POI to aim at -- towardPOI only ever points inward -- so the
        // outward azimuth is written as an explicit compass yaw, the same way
        // the cross passes hold a side-on camera.
        heading: { mode: 'smoothTransition', angle: ((angDeg + 540) % 360) - 180 },
        photo: true,
        pass: 'surround',
        lineStart: i === 0,
      });
    }
  }
  return { pts, n, r, pitch, heights };
}

// The context ring: a TIGHT circle at the plan's ceiling, in the middle of the
// site, camera facing out, all the way round.
//
// Every other pass photographs the middle of the box, so a splat trained on
// them alone is a subject floating in a void -- fly a camera through it and
// there is no horizon, nothing at any distance, and no sense of where you are.
// This is the only pass that answers "what is this place next to".
//
// Be clear about what it is NOT. It does not buy distant geometry, and the
// arithmetic is not close. The photogrammetric floor for reliable depth is a
// base-to-height ratio around 0.35 -- to triangulate something D metres away
// the two cameras that see it want to be about 0.35 D apart -- so this ring's
// 40 m of diameter is real depth out to 114 m and nothing beyond. A city
// skyline at 2-5 km sits at B/H 0.05-0.11 and lands as a backdrop at some
// plausible radius. The right response to that is to want it, not to fight it:
// a backdrop is what makes the result feel like a place.
//
// What it does buy is 360 degrees of horizon at consistent exposure for two
// minutes of flying, the mid-distance annulus the grids stop short of, and a
// very strong internal view graph -- consecutive outward frames overlap hugely
// and match trivially, which is the opposite of the failure mode that killed a
// ground-level pass on a 5.5 ha capture (22% registered; see
// docs/capture-planning-large-area.md).
//
// The wide baseline on anything genuinely distant still has to come from the
// SURROUND ring at the perimeter and from the grids, which see the same far
// field from opposite ends of the site. Fly both. This ring on its own is a
// panorama, and a panorama will float.
const CONTEXT_RADIUS = 20;

function contextPass(g) {
  const { f, alt, cam, frontOverlap } = g;
  const r = CONTEXT_RADIUS;
  const { n, pitch } = outwardRing(cam, frontOverlap);
  const view = fov(cam);
  const half = (view.v * 90) / Math.PI;          // half the vertical FOV, degrees

  // The second frame at every station, and the reason this pass joins the rest
  // of the capture instead of sitting beside it as a disconnected component.
  //
  // The horizon frame's lower edge lands on the ground at 1/tan(v - SKY_MARGIN)
  // times the altitude -- 0.76 x altitude on this lens -- so from a ring in the
  // middle of a SMALL site the horizon frame contains no ground the rest of the
  // plan has ever photographed. Rather than make the radius or the altitude
  // answer for that, take one more frame steep enough to see in under the ring
  // itself: then its near edge is inside the nadir grid and its far edge
  // overlaps the horizon frame, from the same optical centre, always.
  //
  // Rotating about the optical centre adds no parallax -- that is not what this
  // is for. It costs a gimbal move and a shutter, not a stop.
  const tieIn = Math.round(Math.max(cam.minGimbalPitch, Math.min(cam.maxGimbalPitch,
    -((Math.atan2(alt, r) * 180) / Math.PI - half))) * 10) / 10;

  const pts = [];
  for (let i = 0; i < n; i++) {
    const angDeg = (360 * i) / n;
    const ang = (angDeg * Math.PI) / 180;
    pts.push({
      ...f.toLatLon(r * Math.sin(ang), r * Math.cos(ang)),
      alt,
      pitch,
      // Two specific frames, not a fan centred on one pitch, so they are set
      // here rather than left to fanPitches.
      shots: tieIn < pitch - 1 ? [tieIn, pitch] : [pitch],
      // No POI to aim at -- towardPOI only ever points inward -- so the outward
      // azimuth is written as an explicit compass yaw, the same way the
      // surround ring and the cross passes hold their cameras.
      heading: { mode: 'smoothTransition', angle: ((angDeg + 540) % 360) - 180 },
      photo: true,
      pass: 'context',
      lineStart: i === 0,
    });
  }
  return { pts, n, r, pitch, tieIn };
}

// Lines flown THROUGH the site with the camera side-on. An orbit only ever
// sees a subject's outside; anything tucked between structures, or facing
// inward, is occluded from every point on the ring. Crossing passes fix that,
// and a sideways camera gives real lateral parallax as you sweep past --
// far more useful than a forward-facing camera, which barely changes view
// direction as it advances.
function transectPass(g) {
  const { halfX, halfY, axis, f, alt, cam, frontOverlap, aimZ, spacingScale, level } = g;
  const alongHalf = axis === 'NS' ? halfY : halfX;
  const crossHalf = axis === 'NS' ? halfX : halfY;

  // How far the stuff we are looking at typically sits. Half the narrow
  // dimension is a decent stand-in for "the other side of the site".
  const look = Math.max(4, Math.min(halfX, halfY)) * spacingScale;
  const frameW = 2 * look * Math.tan(fov(cam).h / 2);
  const shotSpacing = Math.max(0.8, frameW * (1 - frontOverlap));
  const lineSpacing = Math.max(3, look);

  const nLines = Math.max(1, Math.ceil((2 * crossHalf) / lineSpacing));
  const dCross = nLines === 1 ? 0 : (2 * crossHalf) / nLines;
  const nShots = Math.max(2, Math.ceil((2 * alongHalf) / shotSpacing) + 1);
  const dAlong = (2 * alongHalf) / (nShots - 1);

  // Aim the camera at the subject's middle from this level's height. A low pass
  // comes out near horizontal, which is what sees under an overhang and into
  // the bottom of a structure; a high one looks down into the gaps instead.
  const pitch = Math.round(-(Math.atan2(alt - aimZ, look) * 180) / Math.PI * 10) / 10;
  void level;

  const pts = [];
  for (let i = 0; i < nLines; i++) {
    const c = nLines === 1 ? 0 : -crossHalf + dCross / 2 + i * dCross;
    const forward = i % 2 === 0 ? 1 : -1; // serpentine
    // Camera looks 90 deg off the direction of travel. Because the serpentine
    // reverses each line, that side alternates -- so a pair of lines covers
    // both flanks without flying the grid twice.
    const travelYaw = axis === 'NS' ? (forward > 0 ? 0 : 180) : (forward > 0 ? 90 : -90);
    const yaw = ((travelYaw + 90 + 540) % 360) - 180;
    for (let j = 0; j < nShots; j++) {
      const k = forward > 0 ? j : nShots - 1 - j;
      const a = -alongHalf + k * dAlong;
      const x = axis === 'NS' ? c : a;
      const y = axis === 'NS' ? a : c;
      const ll = f.toLatLon(x, y);
      pts.push({
        ...ll,
        // Over what stands in its way, like the rings and the grid; at "Max"
        // over a courtyard the cross passes were the 38 legs left red, and
        // their levels are capped at the altitude, so lifting the level could
        // never clear them.
        alt: g.floor ? Math.max(alt, g.floor(ll.lat, ll.lon)) : alt,
        pitch,
        heading: { mode: 'smoothTransition', angle: yaw },
        photo: true,
        pass: 'transect',
        lineStart: j === 0,
      });
    }
  }
  return { pts, nLines, nShots, lineSpacing, shotSpacing, pitch, look };
}

// A rectangle is four taps, one at each corner. Older saved plans and links
// carry a rect, and this is how they arrive at a planner that no longer has
// one -- exactly, since a box's hull is its own corners.
export function pointsFromRect(rect, height = 0) {
  return [
    { lat: rect.south, lon: rect.west, height },
    { lat: rect.south, lon: rect.east, height },
    { lat: rect.north, lon: rect.east, height },
    { lat: rect.north, lon: rect.west, height },
  ];
}

// `site` is what you tapped: `{ points: [{lat, lon, height}], shape }`. The
// footprint derived from those points is what gets flown -- see js/shape.js for
// why that derivation is a table rather than a rule.
// The passes flown as straight legs, which interval mode reduces to their turns.
const STRAIGHT_PASSES = new Set(['nadir', 'oblique', 'transect']);

export function planMission(site, opts, cam) {
  const p = { ...DEFAULTS, ...opts };
  const points = site?.points ?? [];
  if (!points.length) throw new Error('a mission needs at least one capture point');
  const shape = site.shape ?? DEFAULT_SHAPE;
  // Marked to be flown around, and therefore also flown around -- which is the
  // flight that photographs them. See objectPass.
  const avoid = site.obstacles ?? [];

  // Two passes at the frame, because the origin wants to be the middle of the
  // footprint and the footprint is not known until there is a frame to build it
  // in. The first frame is a scratch one at the mean of the taps; the second is
  // the one everything downstream measures in, and it sits where every pass
  // already assumes the middle is.
  const mean = (k) => points.reduce((t, q) => t + q[k], 0) / points.length;
  const scratch = frame(mean('lat'), mean('lon'));
  const rough = footprintOf(points.map((q) => scratch.toLocal(q.lat, q.lon)), shape);
  const rb = bounds(rough);
  const mid = scratch.toLatLon((rb.x0 + rb.x1) / 2, (rb.y0 + rb.y1) / 2);

  const f = frame(mid.lat, mid.lon);
  const local = points.map((q) => ({ ...f.toLocal(q.lat, q.lon), height: q.height ?? 0 }));
  const hull = footprintOf(local, shape);
  const bb = bounds(hull);
  const halfX = Math.max(Math.abs(bb.x0), Math.abs(bb.x1));
  const halfY = Math.max(Math.abs(bb.y0), Math.abs(bb.y1));
  // Only worth clipping to a footprint that has an inside. One or two taps
  // describe a spot, not an outline, and the orbit is the pass that matters there.
  const clip = polygonArea(hull) > 1 ? hull : null;
  const reach = circumradius(hull, { x: 0, y: 0 });

  // How tall the thing is, from the taps rather than from a slider: the tallest
  // point you marked. Everything that used to read `subjectHeight` -- where the
  // orbit aims, how low the rings start, how far the auto-fit search reaches
  // down -- now answers to what you actually said was there.
  p.subjectHeight = opts.subjectHeight
    ?? local.reduce((h, q) => Math.max(h, q.height ?? 0), 0);

  const subjects = subjectsOf(local, hull, avoid, f);
  // Everything solid, imported or not. What the rings keep clear of.
  const hazards = hazardsOf(local, hull, avoid, f);

  const fp = footprint(cam, p.altitude);
  const sideSpacing = Math.max(1, fp.across * (1 - p.sideOverlap));
  const fwdSpacing = Math.max(1, fp.along * (1 - p.frontOverlap));

  const waypoints = [];
  const passes = [];
  // Every distinct height the plan flies, tagged with what owns it, so the 3D
  // view can hand a dragged level back to the knob that set it.
  const heightLevels = [];
  // The heights each multi-level pass actually flew, so the UI can pin one of
  // them without having to re-derive the whole spread.
  let orbitHeightsUsed = null;
  let transectHeightsUsed = null;
  // `push(...pts)` blows the call stack once a pass runs into six figures of
  // points, which a big box at low altitude does; append instead of spreading.
  const add = (pts) => { for (const q of pts) waypoints.push(q); };

  // Something always flies at the set altitude -- the grids, the top orbit ring,
  // the top cross level -- and they are tied to it rather than to each other,
  // so that level answers to the altitude slider and never to one pass.
  // Except a painted wall or slope alone: nothing flies at the altitude then, and a "40 m"
  // chip over a plan whose top row is 15 m was a number about nothing.
  if (!p.painted?.pts.length || p.nadir || p.oblique || p.orbit || p.transect || p.establish) {
    heightLevels.push({ kind: 'altitude', index: 0, z: p.altitude });
  }
  if (p.nadir) {
    const r = gridPass({
      halfCross: halfX, halfAlong: halfY, sideSpacing, fwdSpacing, clip,
      axis: 'NS', f, alt: p.altitude, pitch: -90, pass: 'nadir', floor: p.surfaceFloor,
    });
    add(r.pts);
    passes.push({ name: 'Nadir grid', count: r.pts.length, detail: `${r.nLines} lines @ ${r.dCross.toFixed(1)} m` });
  }
  if (p.oblique) {
    const r = gridPass({
      halfCross: halfY, halfAlong: halfX, sideSpacing, fwdSpacing, clip,
      axis: 'EW', f, alt: p.altitude, pitch: p.obliquePitch, pass: 'oblique', floor: p.surfaceFloor,
    });
    add(r.pts);
    passes.push({ name: `Oblique grid ${p.obliquePitch}°`, count: r.pts.length, detail: `${r.nLines} lines @ ${r.dCross.toFixed(1)} m` });
  }
  if (p.transect) {
    const aimZ = (p.subjectHeight ?? 0) / 2;
    const nLevels = Math.max(1, p.transectLevels ?? 1);
    // Spread from a low band up to the set altitude, never below 2 m. The low
    // pass is the one that earns its place -- it is the only camera in the whole
    // plan that looks under things.
    const lowest = Math.max(2, Math.min(p.altitude, p.altitude * 0.35));
    const derived = nLevels === 1
      ? [p.altitude]
      : Array.from({ length: nLevels }, (_, k) => lowest + ((p.altitude - lowest) * k) / (nLevels - 1));
    const xTop = derived.length - 1;
    const levels = p.transectHeights?.length === derived.length
      ? p.transectHeights.map((z, i) => (i === xTop ? p.altitude : Math.min(z, p.altitude)))
      : derived;
    transectHeightsUsed = levels;

    for (let li = 0; li < levels.length; li++) {
      const levelAlt = levels[li];
      if (levelAlt !== p.altitude) heightLevels.push({ kind: 'transect', index: li, z: levelAlt });
      for (const axis of ['NS', 'EW']) {
        const r = transectPass({
          halfX, halfY, axis, f, cam, aimZ, level: li, floor: p.surfaceFloor,
          alt: levelAlt, frontOverlap: p.frontOverlap,
          spacingScale: p.transectSpacingScale ?? 1,
        });
        add(r.pts);
        passes.push({
          name: `Cross ${axis === 'NS' ? 'N–S' : 'E–W'} @ ${levelAlt.toFixed(1)} m ${r.pitch}°`,
          count: r.pts.length,
          detail: `${r.nLines} line${r.nLines > 1 ? 's' : ''}, side-on at ${r.look.toFixed(0)} m`,
        });
      }
    }
  }
  if (p.orbit && subjects.length) {
    // Nearest-first, so the route walks from one thing to the next rather than
    // criss-crossing the site between them.
    const order = [...subjects];
    const visited = [];
    let at = { x: 0, y: 0 };
    while (order.length) {
      let best = 0;
      for (let i = 1; i < order.length; i++) {
        if (Math.hypot(order[i].x - at.x, order[i].y - at.y)
            < Math.hypot(order[best].x - at.x, order[best].y - at.y)) best = i;
      }
      const [next] = order.splice(best, 1);
      visited.push(next);
      at = next;
    }

    const rings = Math.max(1, p.orbitRings);
    let count = 0;
    let tightCount = 0;
    let tallest = null;
    const flownRings = [];

    // Getting from one dome to the next is a leg like any other, and the
    // aircraft flies it straight. A dome round a bush sits at three metres and
    // the next one is across the site, so the direct line between them goes
    // through whatever stands in between -- which is exactly the tree you
    // marked. Climb out of each dome and travel above everything.
    //
    // The vertical part is safe by construction: it rises from a station that
    // is already standing clear of its own subject. The horizontal part is at
    // transitZ, which clears the tallest thing on the site by the clearance.
    const transitZ = Math.max(...hazards.map((q) => q.height)) + (p.subjectClearance ?? 2);
    const overhead = (w, z = transitZ) => ({
      ...w, alt: z, photo: false, transit: true,
      heading: { mode: 'followWayline' }, pitch: -90, lineStart: false,
    });
    for (const subject of visited) {
      const r = objectPass({
        subject,
        // Everything solid except this thing itself -- including what was
        // imported, which the rings must clear even though they never orbit it.
        others: hazards.filter((o) => o !== subject
          && !(Math.abs(o.x - subject.x) < 0.01 && Math.abs(o.y - subject.y) < 0.01)),
        f, cam, frontOverlap: p.frontOverlap, rings,
        clearance: p.subjectClearance ?? 2, pitchOverride: p.orbitPitch,
        standoff: p.orbitStandoff ?? 0,
        surfaceFloor: p.surfaceFloor,
        // Only the tallest subject's rings drive the altitude scale, and only
        // its heights are the ones the 3D view can pin -- see orbitHeightsUsed.
        pinned: p.orbitHeights,
      });
      // And a tight ring OVER an area -- inside it, low -- where the survey can
      // vouch for the height at every station. The dome stands outside the
      // whole footprint (half its span, plus clearance, plus 2 m), so over a
      // painted playground every frame was taken from beyond its edge;
      // Andrzej: "why dont we do a regular or semi-regular smaller ring above
      // the drawn area at lower height". Only for something with an area to
      // be inside of, and only with the survey, which is what keeps it clear.
      const tight = p.surfaceFloor && subject.kind === 'capture' && subject.span >= 8
        ? tightRing({ subject, f, cam, frontOverlap: p.frontOverlap,
          clearance: p.subjectClearance ?? 2, surfaceFloor: p.surfaceFloor })
        : [];
      if (tight.length) {
        // Into it over the top, like into any ring: straight across from the
        // dome's last station at tight-ring height ran through a crown at
        // Emilii Plater. At the higher of the two rings' tops, then straight
        // down onto the first tight station, whose column is clear.
        const hopZ = Math.max(...tight.map((q) => q.alt), ...r.pts.map((q) => q.alt));
        r.pts = [...r.pts, overhead(tight[0], hopZ), ...tight];
        tightCount += tight.length;
      }
      if (r.pts.length) {
        // Only worth the two waypoints when the ring is actually below the
        // transit height: a dome round the tallest thing already ends up there.
        const needsLift = r.heights.some((h) => h < transitZ - 0.5);
        // With the survey under it, the way in and out is at the ring's own
        // highest station: a station is lifted over whatever stands beside
        // it, so the column above every station is clear, and arriving at the
        // top of the ring then dropping straight down onto the first one
        // cannot clip what the ring climbs over. At the subject's height plus
        // clearance -- 6 m over a playground -- the way in ran straight
        // through the crowns round the courtyard at Emilii Plater.
        const inZ = p.surfaceFloor ? Math.max(transitZ, ...r.pts.map((q) => q.alt)) : transitZ;
        if (needsLift || p.surfaceFloor) add([overhead(r.pts[0], inZ)]);
        add(r.pts);
        if (needsLift || p.surfaceFloor) add([overhead(r.pts[r.pts.length - 1], inZ)]);
      }
      count += r.pts.length;
      flownRings.push(r.heights.length);
      if (!tallest || subject.height > tallest.subject.height) tallest = { subject, r };
    }
    // The altitude scale can only speak for one set of heights, so it speaks
    // for the tallest thing -- the one whose rings reach highest.
    orbitHeightsUsed = tallest.r.heights;
    tallest.r.heights.forEach((h, i) => {
      if (!heightLevels.some((lv) => Math.abs(lv.z - h) < 0.05)) {
        heightLevels.push({ kind: 'orbit', index: i, z: h });
      }
    });
    const nCap = visited.filter((q) => q.kind === 'capture').length;
    const nObs = visited.length - nCap;
    // A dome squeezed between a raised floor and a short subject honestly flies
    // fewer rings than were asked for, so report what was flown.
    const ringTally = [...new Set(flownRings)].sort((a, b) => b - a)
      .map((n) => `${flownRings.filter((x) => x === n).length}\u00d7${n}`)
      .join(', ');
    const sameEverywhere = new Set(flownRings).size === 1;
    if (tightCount) {
      passes.push({ name: 'Tight ring', count: tightCount,
        detail: 'inside the painted area, low, each station clear of what stands beside it' });
    }
    passes.push({
      name: `Orbit ${visited.length} thing${visited.length === 1 ? '' : 's'}`,
      count,
      // The radius is in here because it is the number the standoff slider
      // moves, and until it was shown there was no way to tell whether a drag
      // had done anything: the rings are 50 m off a 40 m tower by default, and
      // that reads as "enormous" rather than as "the framing distance".
      detail: `${sameEverywhere ? `${flownRings[0]} ring${flownRings[0] === 1 ? '' : 's'} each`
        : `rings ${ringTally}`} · tallest ${tallest.subject.height.toFixed(0)} m`
        + ` · r = ${Math.round(Math.max(...tallest.r.radii))} m`
        + `${nObs ? ` · ${nCap} tapped, ${nObs} obstacles` : ''}`,
    });
  }
  if (p.surround) {
    const r = surroundPass({
      halfX, halfY, reach, pad: p.orbitPad, f, cam, frontOverlap: p.frontOverlap,
      alt: p.altitude, rings: Math.max(1, p.surroundRings),
    });
    add(r.pts);
    // Rings below the top one get a label on the altitude scale but no grip:
    // nothing here is derived from a height the way the orbit's aim is, so
    // there is nothing for a drag to write back to.
    passes.push({
      name: `Surround ${r.pitch.toFixed(0)}°`,
      count: r.pts.length,
      detail: r.heights.length > 1
        ? `${r.heights.length} rings, 360° in ${r.n}`
        : `360° in ${r.n}, r = ${r.r.toFixed(0)} m`,
    });
  }

  if (p.context) {
    const r = contextPass({ f, alt: p.altitude, cam, frontOverlap: p.frontOverlap });
    add(r.pts);
    passes.push({
      name: `Context ring ${r.pitch.toFixed(0)}°`,
      count: r.pts.length,
      detail: `360° in ${r.n}, r = ${r.r.toFixed(0)} m`
        + (r.pts[0].shots.length > 1 ? ` · tie-in frame at ${r.tieIn.toFixed(0)}°` : ''),
    });
  }

  // The establishing ring, whenever it is asked for, and OUTSIDE everything
  // else. It used to be dropped wherever the widest detail frame already held
  // the whole site -- which is every single building: a point, 20 x 15,
  // 60 x 16 and a 30 x 30 tower all lost it, only a 100 x 80 m site kept it
  // (measured 2026-11-15). And where it did fly round a small site it came out
  // at r = 17 m, inside the orbit. Andrzej, the same day: "i want context
  // around!" -- the ring is for what surrounds the subject, so it stands 10 m
  // beyond the furthest photo stop and looks in across it.
  if (p.establish) {
    // The facade's stations too, though they are added below it: with a
    // painted wall they are the ONLY other photo stops, and measuring just
    // what came before left `beyond` at 0 -- at Lagos on 2026-11-16 a 15 m
    // ring flew beside the wall's column, not round it ("no outer ring again
    // as i draw").
    let beyond = 0;
    for (const w of [...waypoints.filter((x) => x.photo), ...(p.painted?.pts ?? [])]) {
      const l = f.toLocal(w.lat, w.lon);
      beyond = Math.max(beyond, Math.hypot(l.x, l.y));
    }
    const r = establishPass({
      halfX, halfY, subjectHeight: p.subjectHeight, f, cam,
      frontOverlap: p.frontOverlap, minAlt: p.altitude, outside: beyond > 0 ? beyond + 10 : 0,
    });
    add(r.pts);
    passes.push({
      name: 'Establishing orbit',
      count: r.pts.length,
      detail: r.covers
        ? `whole site in frame, r = ${r.r.toFixed(0)} m at ${r.alt.toFixed(0)} m`
        : `${((100 * r.frameW) / r.diag).toFixed(0)}% of the site in frame — the ceiling stops it framing all of it`,
    });
  }

  // A painted wall's or slope's stations, worked out by js/facade.js or
  // js/slope.js from the terrain grid: a set distance off the surface, facing it.
  // Taken as given -- NOT floored by surfaceFloor, whose whole job is to lift a
  // station over what is under it, and these stand beside a wall below its
  // top on purpose. The flight check still measures every leg against the
  // surface afterwards.
  if (p.painted?.pts.length) {
    const st = p.painted.pts;
    // Down into the street from overhead, never across. With the establishing
    // ring in front of it, the leg from the ring (40 m) to the first station
    // (5.6 m, in the street between two blocks) ran on a slant straight
    // through the painted block -- Lagos 2026-11-14, one leg struck. So a
    // transit point over the first station at the ring's height: the hop
    // across is up there, and the drop is the column the facade itself flies.
    const last = waypoints[waypoints.length - 1];
    const first = st[0];
    if (last && last.alt > first.alt) {
      waypoints.push({
        lat: first.lat, lon: first.lon, alt: last.alt, pitch: first.pitch, photo: false,
        pass: 'transit', heading: { mode: 'followWayline' },
      });
    }
    add(st.map((w) => ({ ...w })));
    passes.push({ name: p.painted.name, count: st.length, detail: p.painted.detail });
    // The bottom and the top only. Stations are floored one by one over an
    // uneven street (js/facade.js), so every distinct altitude was a chip --
    // 13 of them down the side of the 3D view at Lagos, for 5 rows.
    const alts = st.map((w) => w.alt);
    for (const z of new Set([Math.min(...alts), Math.max(...alts)])) heightLevels.push({ kind: st[0].pass, index: 0, z });
  }

  // Where each camera actually points. followWayline aims along the leg to the
  // next waypoint; towardPOI aims at the box centre. Needed by both the map
  // pose ticks and the 3D frustums, so it belongs in the plan, not the view.
  // The way in, if a takeoff point was given. Two waypoints: up over where you
  // are standing, across at that height, and then the flight's own first
  // station -- which the aircraft descends into vertically inside whatever
  // clearing the capture already proved was clear.
  if (p.approachFrom && waypoints.length) {
    const a = p.approachFrom;
    const alt = a.alt ?? Math.max(p.altitude + 10, 30);
    const first = waypoints[0];
    // Five metres along the way rather than exactly overhead: a waypoint on top
    // of the takeoff point is a zero-length leg, and nothing downstream has a
    // bearing to give it.
    const away = bearing({ lat: a.lat, lon: a.lon }, first);
    const lead = frame(a.lat, a.lon).toLatLon(
      5 * Math.sin((away * Math.PI) / 180), 5 * Math.cos((away * Math.PI) / 180));
    const transit = (at) => ({
      ...at, alt, pitch: first.pitch, photo: false, pass: 'transit',
      heading: { mode: 'followWayline' },
    });
    waypoints.unshift(transit(lead), transit({ lat: first.lat, lon: first.lon }));
  }

  waypoints.forEach((w, i) => {
    if (w.heading.mode === 'smoothTransition') {
      w.yaw = w.heading.angle;
      return;
    }
    if (w.heading.mode === 'towardPOI' && w.heading.poi) {
      w.yaw = bearing(w, w.heading.poi);
      return;
    }
    const next = waypoints[i + 1];
    if (next && next.pass === w.pass) w.yaw = bearing(w, next);
    else if (i > 0 && waypoints[i - 1].pass === w.pass) w.yaw = waypoints[i - 1].yaw ?? 0;
    else w.yaw = 0;
  });

  // A distance trigger fires one frame; the fan only exists in waypoint mode.
  const shotsPerStop = p.photoMode === 'interval' ? 1 : Math.max(1, p.shotsPerStop);
  waypoints.forEach((w) => {
    // A pass may cap its own speed -- a facade or slope station 10 m off a
    // surface flies at 3 m/s (app.js withPainted) -- and the slider must not
    // lift it back: it did, and a wall was flown at whatever the slider said.
    w.speed = w.pass === 'transit' ? p.approachSpeed : Math.min(p.speed, w.speed ?? Infinity);
    // The context ring picks its own two frames -- the horizon and the tie-in
    // are a specific pair, not a fan centred on one pitch -- so leave them
    // alone. A distance trigger can only fire one frame, so interval mode
    // keeps the horizon and loses the tie-in.
    if (w.shots) {
      if (p.photoMode === 'interval') w.shots = [w.pitch];
      return;
    }
    w.shots = fanPitches(w.pitch, w.pass === 'transit' ? 1 : shotsPerStop, p.shotSpread, cam);
  });

  // In interval mode only the turns of the straight legs are waypoints; the
  // photos come from a distance-triggered action group. Everything else keeps
  // every point: a ring reduced to its endpoints is a straight line, and a
  // facade or slope station is a photo with its own heading and pitch. This
  // was a list of the passes to KEEP, and every pass added since -- the tight
  // ring, the establishing ring, the facade, the slope -- was cut to its ends.
  let exported = waypoints;
  let photos = waypoints.reduce((n, w) => n + (w.photo === false ? 0 : w.shots.length), 0);
  if (p.photoMode === 'interval') {
    exported = waypoints.filter((w, i) => !STRAIGHT_PASSES.has(w.pass)
      || w.lineStart || i === waypoints.length - 1 || waypoints[i + 1]?.lineStart);
  }
  exported.forEach((w, i) => { w.exportIndex = i; });

  let dist = 0;
  for (let i = 1; i < waypoints.length; i++) dist += distM(waypoints[i - 1], waypoints[i]);

  if (p.photoMode === 'interval') photos = Math.round(dist / fwdSpacing);

  // Waypoint-per-photo stops at every point; interval mode flies straight
  // through. Extra frames in a fan cost a gimbal move plus a shutter, not a stop.
  const extraShots = exported.reduce((n, w) => n + w.shots.length - 1, 0);
  const stopPenalty = p.photoMode === 'waypoint' ? exported.length * 2.5 + extraShots * 2 : 0;
  const seconds = dist / Math.max(p.speed, 0.1) + stopPenalty;

  return {
    params: p,
    cam,
    site: { points, shape, obstacles: avoid },
    subjects,                   // every tall thing, in local metres
    hull,                       // the footprint, in local metres
    points: local,              // the taps themselves, in local metres, with heights
    frame: f,
    centre: f.toLatLon(0, 0),
    sizeX: halfX * 2,
    sizeY: halfY * 2,
    waypoints,          // every planned photo station (for drawing)
    exported,           // what actually goes into the KMZ
    passes,
    levels: heightLevels,
    heights: { orbit: orbitHeightsUsed, transect: transectHeightsUsed },
    stats: {
      photos,
      waypoints: exported.length,
      shotsPerStop,
      distanceM: dist,
      seconds,
      minutes: seconds / 60,
      batteries: Math.ceil(seconds / 60 / p.usableFlightMin),
      gsdCm: gsdCm(cam, p.altitude),
      footprint: fp,
      sideSpacing,
      fwdSpacing,
      // The footprint's own area, which is the ground you are paying to fly
      // over -- not the bounding box around it.
      areaHa: (polygonArea(hull) || halfX * 2 * halfY * 2) / 10000,
      reachM: reach,
    },
  };
}

// DJI Fly refuses missions over 200 waypoints, which a full 3-pass 3DGS capture
// blows past on anything bigger than a house. Split into consecutive chunks the
// app exports as numbered KMZs; each keeps the serpentine order so flying them
// back to back is identical to flying one long mission.
export const DJI_FLY_MAX_WAYPOINTS = 200;

export function splitMission(mission, maxWp = DJI_FLY_MAX_WAYPOINTS) {
  const wps = mission.exported;
  if (wps.length <= maxWp) return [{ ...mission, part: 1, parts: 1 }];
  const parts = Math.ceil(wps.length / maxWp);
  const per = Math.ceil(wps.length / parts);
  const out = [];
  for (let i = 0; i < parts; i++) {
    const slice = wps.slice(i * per, (i + 1) * per).map((w, j) => ({ ...w, exportIndex: j }));
    out.push({ ...mission, exported: slice, part: i + 1, parts });
  }
  return out;
}

// "Propose a flight for this box" -- the whole point of the app. A 3-pass plan
// at 40 m over anything larger than a courtyard blows past both DJI Fly's 200
// waypoint cap and a single battery, so search for the lowest altitude (best
// GSD) that fits both budgets, preferring waypoint-per-photo because that is
// the shutter mode every DJI Fly build is known to honour.
export function proposePlan(site, base, cam, budget = {}) {
  const maxWp = budget.maxWaypoints ?? DJI_FLY_MAX_WAYPOINTS;
  const maxMin = budget.maxMinutes ?? (base.usableFlightMin ?? DEFAULTS.usableFlightMin);

  // A plan that does not fly is not a fit, however cheap it is. Auto-fit used to
  // ask only whether a mission fitted the battery and DJI Fly's waypoint cap,
  // which over a statue in a courtyard picked the lowest altitude available and
  // sent the grids straight through the twelve metre walls around it. The
  // altitude search is exactly where that has to be caught: by the time the
  // collision warning appears, the app has already recommended the flight.
  const clearance = base.subjectClearance ?? DEFAULTS.subjectClearance ?? 2;
  const boxes = (site.obstacles ?? []).filter((o) => (o.height ?? 0) > 0);

  // The SAME geometry the app's own collision check uses. Squaring a box off
  // here made auto-fit measure a 40 x 12 m building as a 12 m square, bless an
  // altitude, and hand back a plan the check then reported ten strikes
  // against -- so an obstacle with an outline is cut into the same convex
  // pieces here as there.
  //
  // Cut ONCE, though. This runs for every altitude the search tries, and every
  // candidate shares a frame: the frame comes from the taps, and the search is
  // only ever varying altitude, rings and shutter mode. Rebuilding the pieces
  // per candidate was seconds of the search's time for the same answer, and the
  // frame is checked rather than assumed.
  let cut = null;
  let cutFrame = null;
  const piecesIn = (f) => {
    if (cut && cutFrame.lat0 === f.lat0 && cutFrame.lon0 === f.lon0) return cut;
    cutFrame = f;
    cut = boxes.flatMap((o, i) => {
      if (o.poly) return localPrisms({ ...o, id: `a${i}` }, f);
      const c = f.toLocal(o.lat, o.lon);
      const hx = (o.spanX ?? o.span ?? SUBJECT_SPAN) / 2;
      const hy = (o.spanY ?? o.span ?? SUBJECT_SPAN) / 2;
      return [{
        id: `a${i}`,
        min: { x: c.x - hx, y: c.y - hy, z: 0 },
        max: { x: c.x + hx, y: c.y + hy, z: Math.max(0.1, o.height) },
      }];
    });
    return cut;
  };

  const hits = (m) => {
    if (!boxes.length) return false;
    // Only what this flight could possibly reach. One box round the whole
    // flight rejects the rest of the import in six subtractions each, and it
    // cannot reject anything real: the box contains every leg, so a piece
    // further from it than the clearance is further than the clearance from
    // every leg. An import can be a thousand obstacles over half a kilometre
    // and a site is seventy metres across.
    const reach = pathBounds(m);
    if (!reach) return false;
    const near = piecesIn(m.frame).filter((b) => aabbGap(reach, b) < clearance);
    return near.length
      ? checkObstacles(m, near, { clearance, verdictOnly: true }).strikes > 0
      : false;
  };
  const fits = (m) => m.stats.waypoints <= maxWp && m.stats.minutes <= maxMin && !hits(m);

  // Over flat ground one ring is enough -- the orbit is a supporting pass, and
  // there is no vertical subject to see from several elevations. The moment
  // something has height, elevation diversity is the biggest single win
  // available: measured, one ring to two is +7.1 points of coverage, where two
  // to three is +0.5 and three to four is +0.8. Re-measured 2026-09-10 on a
  // 23 m subject at 3 m clearance: +6.1 and then +0.0. Which is why the search
  // prefers TWO and steps down to one, rather than starting at three.
  // Height comes from the taps now, so ask the planner rather than the caller:
  // one cheap plan settles whether there is anything vertical here at all.
  const probe = planMission(site, { ...base, altitude: 40 }, cam);
  const subjectHeight = probe.params.subjectHeight;
  const hasHeight = subjectHeight > 0.5;
  // Down from whatever is set, never up. Auto-fit exists to make a plan FIT --
  // a battery, DJI Fly's waypoint cap, the obstacles -- and dropping a ring is
  // one of the few ways it can. Adding one is not its business: a plan opens
  // with a single ring and the rest are yours to ask for, and a search that
  // started at three handed back three however few you had chosen.
  const want = hasHeight ? Math.max(1, Math.round(base.orbitRings ?? DEFAULTS.orbitRings)) : 1;
  const ringChoices = Array.from({ length: want }, (_, i) => want - i);

  // How low the search may go. Over flat ground 20 m is a sensible floor. With
  // a subject that has height, the useful altitudes are just above it -- an
  // under-canopy playground wants 5-8 m, and a 20 m floor could never find it.
  //
  // Never below the clearance, though. The clearance is how close you are
  // willing to come to anything, and the ground is a thing: auto-fit was
  // proposing 5 m to a pilot who had asked for 16 m of it, and the readout then
  // told them 5 m was too low. Two of this app's own answers disagreeing in one
  // box is worse than either of them being wrong.
  const floorAlt = Math.max(clearance,
    hasHeight ? Math.max(3, Math.round(subjectHeight * 1.5)) : 20);
  const step = hasHeight ? 1 : 5;

  // Lowest altitude (best GSD) that fits, for one shutter mode and ring count.
  const lowestFit = (photoMode, orbitRings, surround, establish = true, context = true) => {
    for (let alt = floorAlt; alt <= 120; alt += step) {
      const m = planMission(site,
        { ...base, altitude: alt, photoMode, orbitRings, surround, establish, context }, cam);
      if (fits(m)) return m;
    }
    return null;
  };

  // Waypoint-per-photo is the only shutter mode every DJI Fly build is known to
  // honour, so exhaust it before considering the distance trigger -- a worse
  // GSD that definitely flies beats a better one that might not.
  const pick = (photoMode, surround, establish = true, context = true) => {
    const options = ringChoices
      .map((r) => ({ rings: r, mission: lowestFit(photoMode, r, surround, establish, context) }))
      .filter((o) => o.mission);
    if (!options.length) return null;
    // Rings cost waypoints, which pushes altitude up. Never trade a lot of
    // ground resolution for them: only accept extra rings whose altitude is
    // within a third of the best altitude available.
    const bestAlt = Math.min(...options.map((o) => o.mission.params.altitude));
    const affordable = options.filter((o) => o.mission.params.altitude <= bestAlt * 1.34);
    return affordable.sort((a, b) => b.rings - a.rings)[0].mission;
  };

  // Auto-fit stays predictable on purpose: lowest altitude that fits, with the
  // ring count set by whether the subject has height. It deliberately does NOT
  // optimise the coverage score -- that produced surprising picks (a single
  // high ring, most of the budget unspent) and it cannot know about a canopy
  // overhead. The scorer's job is to tell the pilot what a plan is missing,
  // which the Coverage and Down-angle readouts and their warnings already do.
  // The surround ring is the first thing to go when a battery will not stretch
  // to everything, and it goes before the shutter mode changes. It is the only
  // pass pointed at something other than the subject, so a capture without it
  // is still the capture that was asked for -- where a capture flown on a
  // trigger no one has seen work might be no capture at all. Over a big site
  // that is the usual outcome: the ring is 900 m of flying at 140 m radius, a
  // quarter of the battery, and none of it spent on the subject.
  const wantSurround = base.surround ?? DEFAULTS.surround;
  const wantEstablish = base.establish ?? DEFAULTS.establish;
  const wantContext = base.context ?? DEFAULTS.context;

  // What gets given up, and in what order, before the shutter does.
  //
  // The surround ring goes first: it is the only pass pointed away from the
  // subject, so a capture without it is still the capture that was asked for.
  // The establishing ring goes next -- it is a wide circuit that costs minutes
  // rather than waypoints, and giving it up means nothing in the plan holds
  // the whole site in one frame, which the capture SOP calls its first failure
  // mode. Both go before the photo mode, because a plan missing a pass is
  // still a plan and one flown on a trigger nobody has seen work on this
  // airframe might be nothing at all.
  // Ordered by what is kept, most valuable first -- and every combination is
  // tried, not just a chain of removals. On a big site the establishing orbit
  // is the wider circuit of the two and costs minutes the surround ring does
  // not, so "surround only" can fit where "establish only" will not; leaving
  // that rung out threw away a ring that would have flown.
  const ladder = [
    { surround: wantSurround, establish: wantEstablish, lost: null },
    ...(wantSurround ? [{ surround: false, establish: wantEstablish, lost: 'surround' }] : []),
    ...(wantEstablish ? [{ surround: wantSurround, establish: false, lost: 'establish' }] : []),
    ...(wantSurround && wantEstablish ? [{ surround: false, establish: false, lost: 'both' }] : []),
    // Last, and only once the other two are already gone. The context ring is
    // the cheapest pass in the plan -- 26 stations, 120 m of flying -- so it
    // is never the right first economy, but it is not free either: on a
    // 200 x 150 m site its two and a half minutes cost 27 m of altitude (93 ->
    // 120 m, measured, and a 29% worse GSD everywhere). Dropping it is
    // the last thing tried before the shutter mode changes, because a capture
    // with no horizon is still a capture and one flown on an unverified trigger
    // may be nothing at all.
    ...(wantContext && wantSurround && wantEstablish
      ? [{ surround: false, establish: false, context: false, lost: 'all three' }] : []),
  ];
  let chosen = null;
  for (const rung of ladder) {
    const m = pick('waypoint', rung.surround, rung.establish, rung.context ?? wantContext);
    if (m) { chosen = { mission: m, lost: rung.lost }; break; }
  }
  const primary = chosen?.mission ?? null;
  const trimmed = chosen?.lost ? chosen.mission : null;
  const LOST_NOTE = {
    surround: 'One battery does not cover the surround ring as well, so it is off — the subject passes come first. Turn it back on and accept a longer flight, or a split.',
    establish: 'One battery does not stretch to the establishing orbit — over a site this size it is a kilometre of flying — so it is off. Nothing in the plan now holds the whole site in one frame, which is the usual reason a reconstruction will not join up across a big site. Turn it back on and accept a longer flight, or a split.',
    both: 'One battery does not cover the surround ring or the establishing orbit, so both are off and the passes that photograph the subject keep the whole battery. Nothing now holds the whole site in one frame. Turn them back on and accept a longer flight, or a split.',
    'all three': 'One battery covers only the passes that photograph the subject: the surround ring, the establishing orbit and the context ring are all off. Nothing holds the whole site in one frame and nothing photographs the horizon, so the result will be a subject in a void. This site wants two flights.',
  };
  const fallback = pick('interval', wantSurround, wantEstablish, wantContext);

  if (primary) {
    const better = fallback && fallback.params.altitude < primary.params.altitude - 5;
    return {
      mission: primary,
      fits: true,
      note: chosen?.lost ? LOST_NOTE[chosen.lost] : null,
      alternative: better
        ? `Distance-interval shutter would fit at ${fallback.params.altitude} m (${fallback.stats.gsdCm.toFixed(2)} cm/px vs ${primary.stats.gsdCm.toFixed(2)}), but that trigger is unverified on this airframe.`
        : null,
    };
  }
  if (fallback) {
    return {
      mission: fallback,
      fits: true,
      note: `Too many stations for one photo per waypoint — proposing the distance-interval shutter instead. That trigger is unverified on the Mini 5 Pro; check your first flight.`,
      alternative: null,
    };
  }

  // Nothing fits either way: hand back the lightest plan and say so plainly.
  let best = null;
  for (const photoMode of ['waypoint', 'interval']) {
    for (let alt = 20; alt <= 120; alt += 5) {
      const m = planMission(site, { ...base, altitude: alt, photoMode }, cam);
      if (!best || m.stats.minutes < best.stats.minutes) best = m;
    }
  }
  return {
    mission: best,
    fits: false,
    alternative: null,
    note: `No single flight covers this area. The lightest plan is ${Math.round(best.stats.minutes)} min over ${best.stats.waypoints} waypoints — shrink the box, or accept the split.`,
  };
}
