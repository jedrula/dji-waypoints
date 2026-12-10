# 3DGS Mission Planner — DJI Mini 5 Pro

**Live: https://jedrula.github.io/dji-waypoints/**

Draw a rectangle, get a proposed autonomous capture flight, export it as a KMZ
that DJI Fly can execute. No accounts, no build step, no dependencies.

Works on a phone, which is the point: a laptop has no GPS and positions itself
from cached Wi-Fi scans (measured 32 minutes stale here). A phone has a real
receiver, so **Where I am** actually lands on the subject. On mobile the panel
stacks above the map and the box is sized by typing metres rather than by
dragging.

```
npm start          # http://localhost:8123
npm test           # geometry, poses, coverage, collision, tiles, undo, KMZ read+write, codes, plans, sync, bridge
cd server && npm test   # projection, height grid, GUGiK index, sync over HTTP, ortho, BDOT lines
npm run compare    # score capture configurations against each other
npm run bridge     # what controller can this machine see?
```

**Where I am** puts a 30 m box at your GPS position with an accuracy circle, so
you can plan standing on site. If a box already exists it keeps its size and
just moves.

## What it plans

Gaussian splatting wants many views of each surface from many angles, which a
plain nadir mapping grid does not give you. The proposal is four passes:

| Pass | Camera | Why |
|---|---|---|
| Nadir grid | −90° | metric backbone, consistent scale, and the down-angle data |
| Oblique cross-grid | −45° | lines run perpendicular to the nadir grid, so the two together cover four azimuths |
| Perimeter orbit | aims at subject | rings form a dome around the site; catches facades and edges the grids miss |
| Surround ring | faces **outward** | the same ring flown backwards to the subject: the horizon, and the landscape the site sits in |
| Context ring | faces **outward**, tight | a small circle in the middle at the ceiling: 360° of skyline for two and a half minutes of flying |
| Cross passes | side-on | lines flown *through* the site, camera 90° off travel — the only pass that sees into gaps |

Published capture guidance the pass set follows: every visible surface should
appear in **at least three** overlapping frames; orbit at **three or more
elevations**, not one; vary the **distance** as well as the height; and do not
under-cover the **down angle** — a surface never photographed from above has no
data for that direction and the splat breaks under a low camera.

### Why the surround ring exists

Every other pass photographs the middle of the box, so a splat trained on them
is a subject floating in a void — no horizon, nothing behind it at any distance,
and therefore no sense of perspective when you fly a camera through the result.
The surround ring is the orbit ring flown with the camera pointing **out**,
tilted so the top of the frame sits just above the horizon. That tilt comes from
the lens, not the altitude: the horizon is at eye level from 5 m and from 100 m
alike, which makes it the one pitch in the planner that does not move when the
altitude slider does.

Where the depth out there comes from is worth being clear about. Two stations on
opposite sides of the ring look along opposite azimuths and share no view, so
this pass **on its own triangulates almost nothing far away** — it is a wide
panorama with a little parallax between neighbours. The long baseline comes from
the inward orbit: an orbit frame looks over the box at the landscape beyond it,
from the far side of the same ring. That pairing is also what keeps the two
image sets connected in SfM, so the ring is worth much more with the orbit on
than without it.

It costs a fixed number of stations — a full 360° whatever the box is — but the
ring itself is as long as the orbit's, which on a large site is a quarter of a
battery spent on something other than the subject. Auto-fit drops it before it
drops anything else, and says so.

### Why the context ring exists, and what it is not

The surround ring laps the whole site. The context ring is the opposite shape
for the same job: a **20 m circle in the middle**, at the plan's ceiling, camera
facing out. On this lens at 80% front overlap: 26 stations, 52 frames, 120 m of
flying, two and a half minutes.

It does **not** buy distant geometry, and the arithmetic is not close. The
photogrammetric floor for reliable depth is a base-to-height ratio around
**0.35** — to triangulate something *D* metres away the two cameras that see it
want to be about 0.35 *D* apart. So this ring's 40 m of diameter is real depth
out to **114 m** and nothing beyond, where the whole 5.5 ha site corner to
corner reaches **671 m**, and a city skyline at 2–5 km sits at 0.05–0.11. That
far field lands as a backdrop at some plausible radius. The right response is to
want it: a backdrop is what makes the result read as a place rather than an
object in a void.

What it does buy is 360° of horizon at consistent exposure, the mid-distance
annulus the grids stop short of, and a very strong internal view graph —
consecutive outward frames overlap hugely and match trivially.

**Every station takes two frames, and the second one is the point.** The horizon
frame's lower edge lands on the ground at `0.76 × altitude` from the aircraft,
so from the middle of a *small* site that frame contains no ground the rest of
the plan has ever photographed, and the ring would reconstruct as a disconnected
component. Rather than make the radius or the altitude answer for that, the
second frame is tilted steeply enough to see in **under the ring itself** — its
near edge is inside the nadir grid and its far edge overlaps the horizon frame,
from the same optical centre. On a low ring the horizon frame already reaches in
and the second frame is not taken.

Rotating about the optical centre adds no parallax, and that is not what it is
for. It costs a gimbal move and a shutter, not a stop.

Auto-fit keeps this ring and pays for it in **altitude**: on a 200 x 150 m site
it climbs from 93 m to 120 m rather than give it up, and it is the last thing
dropped when nothing else will fit. The full planning argument, with the
measurements behind it, is in `docs/capture-planning-large-area.md`.

### Finding yourself on the map

A phone carried to the site opens where you are standing rather than at a
hardcoded city centre, and the crosshair button re-centres on demand. That is
all the receiver is used for.

It used to be used for more. **Capture where I stand** placed a capture point at
the position the phone reported, grew its box by the accuracy of that fix so it
enclosed the thing wherever inside the circle you had actually stood, refused
anything looser than +/-25 m, and showed a live accuracy readout over the button
so you could wait for it to come good rather than pressing it and being told no.
All of that is **removed**. A capture point is a tap and only a tap, in one
place, and the receiver's job is to tell you where to tap.

What went with it, because none of it had a caller left: the +/-25 m refusal, the
box-growing, the live readout and its geolocation watch, and the three-way
good / usable / too-vague grade. `js/walk.js` is gone; the square a tap leaves
and the height parser -- the only two things in it anything still called -- moved
into `js/site.js`.

For scale: a phone in open sky reports single-digit metres, and 3 to 5 m is a
good day. Sub-metre is not something a phone browser does -- that needs RTK
corrections and a receiver to apply them.

A crosshair under the zoom control centres the map on you and leaves a dot with
the accuracy circle around it, so you can see yourself against the footprint you
are growing. On a phone the app does that by itself on arrival -- a phone is
carried to the site, and a hardcoded city centre is no use there -- but only
when the address bar has not already named somewhere: a shared plan, or a link
with a centre in it, was written by someone who had looked at that place and
meant it.

### Where the lowest ring sits

Rings spread from a floor up to the set altitude. Without obstacles that floor
is half the altitude — a shape, not a measurement. With them it is the tallest
thing on the site plus your clearance, so the first orbit skims the tops
instead of guessing.

A floor at or above the altitude is **ignored rather than clamped**. That is the
under-canopy case: you have deliberately set an altitude below the things around
you, and collapsing every ring onto the ceiling would be a silent answer to a
question you meant to ask. The collision check is what tells you about that, and
it already does.

### Why cross passes exist

An orbit only ever sees a site's outside. Anything tucked between structures, or
facing inward, is occluded from every point on the ring. Cross passes fly lines
through the middle with the camera **90° off the direction of travel**, which is
what gives lateral parallax as you sweep past — a forward-facing camera barely
changes view direction as it advances, so it adds frames without adding
information. The serpentine reverses each line, so one grid covers both flanks,
and running both axes gives four azimuths.

### Where height diversity comes from

**Subject height** drives it, and it defaults to **3 m** — almost everything
worth splatting has height, so flat ground is the unusual case. Drawing a box
and touching nothing else on a 69 x 49 m site gives:

| Height | Waypoints | Tilts | Passes |
|---|---|---|---|
| 17.0 m | 32 | −15.1° | orbit |
| 25.5 m | 32 | −23.8° | orbit |
| 34.0 m | 135 | −90°, −45°, −33.1° | nadir, oblique, orbit |

Set subject height to 0 and the same box collapses to a single 30 m ring,
because over flat ground every pass points down and there is nothing to see
from several elevations.


Only the **orbit** varies altitude. The nadir and oblique grids fly one height
each — conventional, and their diversity comes from tilt and direction. Cross
passes also default to one height, and that was measured rather than assumed:

| Cross-pass levels | Alone | With 2 orbit rings |
|---|---|---|
| 1 | 45% coverage, 9% low walls | 85% low walls |
| 2 | 50% coverage, 12% low walls | 85% low walls |
| 3 | 54% coverage, 14% low walls | — |

On their own, extra levels help. Alongside a multi-ring orbit they are
redundant: the low ring already flies near-horizontal and sees the bottoms of
things from 360°, so a second cross-pass height buys 0.2 extra views per low
wall sample. `transectLevels` exists in the planner if you want it; it is not
in the UI because there is no configuration a person would actually fly where
it earns its waypoints.

### Why the orbit is a dome

Multi-ring orbits pull in as they rise, holding a constant slant range to the
subject. That keeps framing and ground resolution even across rings, and sweeps
the tilt from near-level at the bottom to a real down-angle at the top. Frames
per ring are bounded to a 7.5–15° step: past that, extra density adds almost
nothing while starving the waypoint budget that another ring would spend far
better.

Line spacing comes from the real footprint of the Mini 5 Pro's camera (24 mm
equiv → 71.6° × 56.8° FOV) at the chosen altitude, times `1 − overlap`.

## Seeing the plan

The map shows the flight path with **live dimensions** on the box while you drag
it, plus a short tick at each station showing where that camera looks — the tick
is a stub for a nadir shot and full length for a horizontal one.

Three basemaps under the Map/Split/3D tabs, and the choice sticks: **Satellite** to
see the actual roof or slab you are planning against, **Streets** to find the
place at all — imagery has no labels, and one courtyard looks much like another
— and **Topo** to see whether the ground under the flight is flat. All three are
Esri, so no API key and no second attribution.

The **3D view** (top-right toggle) is the one that matters once a plan uses more
than one altitude: multi-ring orbits, or comparing pass heights. It draws the
ground grid, the box, the path coloured by pass, and a frustum wedge per camera
so you can see what each shot actually frames. Drag to orbit, scroll to zoom.
**Split** puts the map and the 3D side by side — "where" and "at what height"
come up together often enough that switching tabs between them is the annoying
part. Drag the divider to give either side more room (double-click to even it
up); where you leave it is remembered. Squeeze the map past the width of its own
floating controls and the basemap picker hides rather than landing on the zoom
buttons. On a phone the two stack instead of splitting, because half a phone
screen is not a map, and the divider moves up and down.

An **altitude scale** stands at whichever box corner currently projects furthest
left, ticked at every height the mission flies and labelled with what is up
there — `34 m nadir + oblique + cross + orbit`, `26 m orbit · −24°`,
`17 m orbit · −15°`. The labels are pinned to the left margin rather than hung
off the mast, so orbiting slides the leader lines and leaves the text where you
last read it, and the mast only hops to another corner when that corner is
clearly better.

**Drag a level to move it.** Each labelled height has a grip; pull it up or down
and the plan replans live. The top level is the altitude: rings spread up *to*
the set altitude, which is also where the grids fly, so the nadir grid, the
oblique grid and the highest orbit ring are one level and stay tied to each
other — drag it and the whole ceiling moves, and nothing can prise them apart.
Below it, dragging a single orbit ring or cross-pass level pins just that one
and leaves the rest of the spread alone. Pinned heights ride along in the plan code,
so a dragged plan reproduces exactly on the other device. Touching any slider —
or an auto-fit — drops the pins and returns the derived spread, which is also
the way back out.
It is a hand-rolled canvas renderer — a few thousand line segments did not
justify pulling in a 3D library.

## Aiming the orbit

The orbit tilt is derived, never hardcoded: it aims at the **middle of the
subject**, so it self-corrects across scales. Set **Subject height** to roughly
how tall the thing you are capturing is.

| Situation | Altitude | Subject height | Resulting tilt |
|---|---|---|---|
| Flat area from above | 55 m | 0 m | −31° |
| Playground equipment | 5 m | 3 m | −13° |
| Same, lower ring | 3 m | 3 m | −5.7° |

That last row is the point: close to a subject with real height, the camera
wants to be near horizontal. Nadir at 3 m sees a 4 m strip of ground and the
tops of things — almost nothing usable for splatting.

## The 200-waypoint problem

DJI Fly refuses missions over 200 waypoints, and a three-pass plan at 40 m blows
past that over anything larger than a courtyard. So drawing a box runs a search
for the **lowest altitude (best GSD) that fits both 200 waypoints and one
battery** and proposes that. Every slider then overrides it; the waypoint counter
turns red when you go over, and an over-budget plan exports as numbered parts you
fly back to back.

Two shutter modes:

- **One waypoint per photo** — a `takePhoto` action at every station. Maximum
  compatibility, burns the waypoint budget fast.
- **Distance interval** — waypoints only at the grid turns plus one
  `multipleDistance` trigger for the whole route. ~10× fewer waypoints. Fewer
  DJI Fly builds are confirmed to honour this, so check the first flight.

## The ground moves too

Every height in this app is above the TAKEOFF POINT, because that is what a DJI
mission means by altitude: the aircraft holds one barometric height for the
whole flight and knows nothing about the hill it is crossing. On flat ground
that is the same as height above the ground. On a slope it is not, and the app
used to have no way of saying so -- it was listed under what the check does not
know, which is a poor place for something this dangerous.

Poland's mapping agency answers it point by point, free, with CORS open, so the
browser asks directly. `x` is the NORTHING and `y` the EASTING -- the Polish
convention, and the opposite of the guess. Checked against Kasprowy Wierch,
which comes back at 1980.7 m one way round and 0 the other, and against Gdansk
at 7.8 m.

Twenty-five samples over the footprint, in well under half a second, measured
over 200 m sites:

    Wroclaw, flat city block        relief    3.4 m
    Kazimierz Dolny, river bluff    relief   29.8 m
    Zakopane, mountain slope        relief  137.5 m

That last one is a crash. Take off at the bottom, fly at "93 m", and the
aircraft is ten metres BELOW the top of its own site. The band says exactly
that now, and offers the altitude that clears it.

It says nothing rather than guessing where it has no data -- the service
answers 0 for "off the edge of my data" as readily as for sea level, and a
false zero on a hillside is the dangerous direction.

**Italy, since 2026-11-03.** Outside Poland the ground comes from TINITALY 1.1
(INGV, CC BY 4.0), a 10 m bare-earth model of the whole country, asked over WCS
straight from the browser in its own UTM 32 grid so the server never resamples
a summit down (`js/terrain.js`). The planner gets a floor from it and the same
adjuster that lifts a plan clear of Polish trees lifts it clear of the slope;
legs that still strike are drawn red on the map and counted in the band.
Strikes only, never "clear": it has no trees and no buildings. At Pizzo Monaco
above San Vito lo Capo the summit cell reads 530.8 m, and a plan taking off
from the foot of its east face came back with its 30 m approach flying into
the rock and its nadir floored to 413 m above the takeoff -- unflyable, and
said so.

### What the point cloud actually gives you

The same agency publishes the raw LiDAR free and unrestricted, and
`tools/lidar-spike.py` goes and gets it. It is not part of the app and is not a
dependency of it -- it needs laspy where the app needs nothing -- but it is
where the importer's assumed heights came from, and it is the shape the real
feature would take.

A tile over Cybulskiego 22 in Wroclaw: **2024, 12 points per square metre,
21 MB, classified** into ground, building and vegetation. Heights measured
above the local ground:

    buildings   p50 24.2 m   p90 29.8 m   max 41.5 m
    trees       p50 20.5 m   p90 28.5 m   max 38.0 m

That is how the building assumption stopped being 9 m. Nine was invented, and
it was wrong by fifteen metres in the median case and by twenty at the address
itself, which is a flight into a wall with the check reporting it clear.

**The delivery problem, and the answer.** Reducing that tile to a 1 m height
raster over a 200 m site gives 39 kB, or 10 kB gzipped -- the same answer,
roughly two thousand times smaller than the LAZ it came from. That is what a
browser should fetch. Preprocessing is the missing piece, not the data.

Three traps, all of which cost a wrong answer that looked right:

- The tile index wants its BBOX as **north,east** with an EPSG:2180 URN, and so
  are the GML envelopes it returns. At Wroclaw both coordinates are about
  362000, so getting it backwards silently hands you neighbouring tiles that
  contain everything except your point.
- Newer surveys are published in **PL-2000 zones**, not PUWG92, and a PL-2000
  easting starts with the zone number: 6432800 rather than 362800. Read one as
  PUWG92 and the tile looks empty.
- **Wires are not classified.** No class 13, 14, 15 or 16 in any tile sampled,
  so power lines still have to come from OpenStreetMap geometry with an assumed
  height. The thing most likely to bring an aircraft down is the thing this data
  does not label.

## What is already standing here

Tapping every tree round a site is work a person gives up on halfway, and the
thing that actually brings a drone down -- a power line -- is invisible from
above. OpenStreetMap knows where they are. **Obstacles here**, the button over
the map in obstacle mode, pulls buildings, trees and power lines for whatever is
on screen.

What it does not know is how tall they are. Measured over a chunk of Wroclaw:

    buildings   83% carry a height or a storey count
    trees       1.2% carry a height, 0% a crown diameter
    towers      0% carry a height

So this imports geometry with confidence and heights with a warning. Anything
invented gets a per-class assumption -- 110 kV tower 40 m, distribution pole
10 m, street tree 18 m, untagged building 9 m -- and is marked as invented: the
name carries a `~`, and the band counts them. Correcting the height yourself
clears the mark, because then it is yours. A height guessed too low is not a
bad photograph, it is a crash, and the app must never quietly claim to know one.

### The box was a lie about nearly every building

An obstacle used to BE its bounding rectangle, and a rectangle is the wrong
shape for a building because buildings follow the road rather than the meridian.
Measured over 755 real OSM footprints in three parts of Poland, through this
app's own importer:

                        bbox area / true area          convex?   pieces
    Wroclaw Cybulskiego  median 1.97x  p90 3.19x  max 8.7x   44%   median 2
    Krakow Rynek         median 2.08x  p90 3.00x  max 7.5x   24%   median 4
    Dominikowo (rural)   median 1.90x  p90 2.22x  max 2.9x   73%   median 1

**86-93% of buildings are inflated by more than 1.5x, and the median building
is doubled.** Even in Dominikowo, where 73% of footprints are plain convex
rectangles, the median box is 1.90x -- because farmhouses face the lane. This is
not a diagonal-building edge case; it is nearly every building there is.

It also rules out the obvious fix. Giving the rectangle a rotation would sort
Dominikowo out and do very little for Krakow, where only a quarter of footprints
are convex and the median needs four pieces however you turn a rectangle.

So an obstacle stores the outline the source actually holds, and the rectangle
is demoted to what it was always good at: a broad phase. Six subtractions that
dismiss a leg before anything exact happens, where being generous costs nothing.

**What it does not buy, so far.** On a 70 m square of the Krakow Rynek with a
block of the city imported -- 148 obstacles, 85 with outlines -- auto-fit picks
41 m whether it is given the outlines or the boxes round them, at either
clearance setting. The outlines do not lower the altitude there, because what
forces that site high is how tall the buildings are and not how fat their boxes
were. A tighter site pressed against one diagonal wall is where the shape should
start deciding the answer, and that has not been measured yet.

What the outlines do buy is a clearance report that is about the building --
see the heights section below for the case where the box was reporting the
neighbour's roof as measured fact -- and the ability to fly between two things
that a pair of overlapping boxes said were one solid mass.

**Convex pieces, cut at question time.** js/collide.js measures a leg against a
solid by ternary search, and the reason that search cannot slip past a near miss
is that point-to-solid distance is convex in the point. True of any convex set;
false the moment a footprint has a reflex corner. So js/prism.js ear-clips a
footprint into triangles first -- every triangle convex by construction -- and
the argument survives verbatim.

The cutting happens per mission and never reaches the store. That matters
because the piece count has an ugly tail: a curved terrace ran to 91. As records
those would blow both the 400-per-import cap and the store's 800; as derived
geometry they cost nothing but arithmetic. One record per building, as before.

Checked against an independent calculation -- rotate the point into a turned
block's own frame and it is a plain rectangle again -- the worst error over a
4900-point sweep is 3.5e-10 m. And the property the whole thing rests on, over
3168 legs swept across and above four footprints: the outline is never closer to
a leg than its own box, and on 643 of them it is further. Those 643 are the
clear air the box was calling a strike.

**Everything degrades to the box.** A ring that crosses itself does not enclose
one definite thing, so no check could be sure it had covered the building: it is
refused at the store, which is also what lets js/prism.js trust what it is
handed. A ring that defeats the clipper is caught by arithmetic that has to
balance -- the pieces must add up to the ring's own area, which a bow tie fails
by 100 square metres -- and falls back to the rectangle the app used before any
of this existed.

**Wires are strips.** A power span used to be chopped into 25 m pieces with an
axis-aligned box round each, because one box round a 300 m diagonal run would
wall off a 300 m square of sky. A strip needs no chopping: it is already the
shape of the wire. The 300 m span in the tests was twelve boxes and is now one
strip, 8.0 m across and 280 m long.

**Trees are still squares.** No OSM tree in a sample of 9908 carried even a
crown diameter, so there is no outline to keep and inventing one would be worse
than admitting there is none.

### Two lists, not one

Imported things are flown around and never orbited -- eighty street trees are
eighty domes and no battery, and you did not ask for any of them. That made a
safety bug the first time it was written, because "what do I orbit" and "what
must I not hit" were the same list: dropping the imports from the subjects
dropped them from the per-station ring floor too, and the domes flew through the
buildings at three metres. `subjectsOf` and `hazardsOf` are separate now. In the
Wroclaw block above that is the difference between ten strikes and none.

The same class of bug lived in auto-fit, which squared every obstacle off to one
span: a 40 x 12 m building measured as a 12 m square, blessed an altitude, and
handed back a plan the collision check then reported strikes against. Auto-fit
measures the same geometry the check measures now, outlines included.

### Asking for less

Most of what this cost was answering more than anyone had asked for, and with a
city block in the way that is the difference between a usable app and a locked
tab. Four things, none of which changes an answer:

* **A bound per building, not per triangle.** Pieces carry their obstacle's id,
  so one box in front of all of them costs one scan of the legs instead of
  twelve. Exact, because a group's box contains its pieces: the group's gap to a
  leg is a lower bound on each piece's, and a bound that is too small only ever
  means measuring something that turns out to be far away.
* **Distances nobody reads.** Every obstacle that came nowhere near still got an
  exact measurement so the app could say "clear by 18 m", and nothing on screen
  says it. 617 ms to 13 ms per replan.
* **A verdict instead of a number.** The altitude search asks only whether a
  flight hits anything, a few hundred times over, and threw the rest away. It
  now stops at the first strike and clips the leg against the solid rather than
  measuring its distance to it.
* **Neighbours dismissed at every station of every orbit.** Rings pull in as
  they rise and never bulge out, so a neighbour further off than the ring's own
  radius is dropped once. Only the outer bound: dropping what sits well inside
  looks just as safe and is not, because the highest ring pulls in to little
  more than the subject's own span.

Measured against the same Krakow import, before and after -- the same benchmark
run against the commit before js/prism.js existed:

                                 as boxes   naive footprints    now
    collision check (per replan)    23 ms        617 ms        13 ms
    coverage score                1254 ms      12529 ms      1124 ms
    auto-fit search               1044 ms    >240000 ms      1309 ms

The middle column is what the footprints cost before any of the four; the first
browser test with it locked the tab up for forty-five seconds.

And one bug found by measuring rather than by reading. `clearingAltitude` took a
bare number, the app handed it `{ clearance: 5 }`, and JavaScript compared
metres with an object: every test inside came out false, so the function that
exists to say "fly at 56 m and you clear it" returned null every single time.
Nothing failed. It takes an options object now, like `checkObstacles` beside it,
and there is a test that asks it the way the app asks it.

### Where the heights should really come from

Poland publishes nationwide LiDAR free (GUGiK). A DSM minus a DTM is a
normalised height model -- literally how tall everything is, trees included,
which is exactly what OSM is missing and exactly what bites you under canopy.
That is the right source for these numbers and it is not wired up; the per-class
guesses are a stopgap that announces itself as one.

Monocular depth estimation on a nadir photograph is not the answer, tempting as
it looks. Those models give relative depth rather than metres, and more to the
point the height is barely in a top-down image at all -- what encodes it is
shadow length and the lean of a building away from nadir, not the cues a depth
model uses. It would produce a confident, plausible, meaningless surface.

## Scoring coverage before you fly

**What the scorer thinks the site is.** It needs surfaces to score, and it used
to invent them: five blocks in a crossroads, sized off the bounding box and the
one global subject height, because that was all the app knew. It was a
reasonable fiction then and it is fiction now that you tap the actual things --
it scored somewhere you never described, and the 3D view drew an imaginary town
on top of the real site.

The proxy is what you tapped. An outline of three or more points is ONE solid,
as tall as the tallest point on it; one or two points are a small cube each,
because two taps outline nothing. A point at zero height contributes no cube at
all, which is right rather than a gap: it marks ground, the ground is sampled
anyway, and a flat site should score as a flat site.

A cube per point is the obvious answer and is wrong, which is worth writing down
because it looks so reasonable: the four corners of a building become four
pillars, and the inward faces of pillars are surfaces no orbit can ever see. Try
it and wall coverage pins at exactly 50% however many rings you fly -- the
scorer goes blind to the one thing it exists to measure.

Changing the model moved the numbers, and the tests moved with it: what they
assert now is which plan beats which, not thresholds that only ever meant
something against the invented geometry. Ring diminishing-returns is measured on
WALLS specifically, since that is the only surface a ring is flown for and the
overall score mixes in tops and ground that no ring can help.


`js/coverage.js` scores a plan geometrically: it builds a rough proxy of the
site, samples every surface, and works out how many cameras actually see each
sample, from how wide a spread of directions, and whether any of them is from
above. That answers most capture questions without rendering a frame or
training a splat.

The 3D view shows it as a heat map — green good, yellow enough views but no
parallax, orange fewer than three views, red never seen — and the review panel
carries **Coverage** and **Down-angle** percentages.

```
npm run compare                      # 25x17 m site, 3 m subject, 7 m orbit
npm run compare -- 60 40 6 12        # width depth subjectHeight altitude
```

`tools/compare.mjs` scores a dozen configurations side by side and prints the
marginal value of each addition. Measured on a 25 x 17 m site with 3 m
structures:

| Addition | Cost | Coverage | Down-angle |
|---|---|---|---|
| 1 → 2 rings | +48 wp | +7.1 | +2.7 |
| 2 → 3 rings | +48 wp | +0.5 | +2.6 |
| 3 → 4 rings | +48 wp | +0.8 | +0.0 |
| 4 → 5 rings | +48 wp | +0.0 | +1.3 |
| add cross passes | +48 wp | +3.8 | +15.6 |
| add nadir grid | +130 wp | +5.5 | **+56.8** |
| 1 → 3 frames per stop | **+0 wp** | +6.5 | +16.5 |

Three things fall out of that. Rings past the second are nearly free of value.
The **frame fan is the best buy in the table** — it costs no waypoints because
the extra frames live in one waypoint's action group, and it converts surfaces
that were outside the frustum into seen ones. And the **nadir grid is the only
thing that fixes the down angle**; no amount of orbiting substitutes.

It scores coverage, not reconstruction quality. Coverage is necessary but not
sufficient — a well-covered surface still reconstructs badly if it is
textureless or moving, and the box proxy does not model the thin structures
(chains, bars, netting) where real captures usually fail.

The proxy is a guess at the layout, but the **occluders are not**: any obstacle
you have drawn blocks the camera as well as the aircraft, so a wall you told the
app about is a wall the score knows it cannot see through.

## What is already there

The plan is geometry in the air. **Obstacles** are geometry on the ground, and
the only question worth asking of the two together is whether they touch.

Tap a building, a tree or a mast, say how tall it is, and every plan gets
measured against it. A tap is a small square, because a tap is all the shape
there is; an imported thing carries the outline its source holds, and the
section above is about why that matters.

Click a box to work on it — in the list, on the map, or on any face of it in the
3D view, and from whichever pane you happen to be in. There is one selection
across all three: the box lights up in 3D with its name and height on a plate
above it, grows corner handles on the map, and its row is brought into view in
the panel, which is where the name and the delete live. Clicking one switches to
the Obstacles pane for you, because being able to select a thing and not being
shown its controls is not selection.

The capture area is sent to the back of the map so that a box drawn inside it is
still the thing you click — the area is the backdrop you place things on. That
does mean a press on an obstacle drags the obstacle, not the area; grab the area
somewhere no box covers, and if you get it wrong, `cmd+Z`. Arming either draw
button makes every box inert for the duration, so a rubber band never begins by
picking something up.

Footprint is edited on the map — drag the box to move it, corners to resize.
Height is edited in 3D — the top face of the live box wears a grip, and you drag
it. That split is not arbitrary: the map is the view that knows where things
are, and 3D is the view that knows how tall they are. Dragging a height while
watching the flight path is the whole reason the 3D view is worth having here.

The three gestures do not collide. On a box, a press that goes nowhere is a
click; a press that moves on the roof resizes; a press that moves anywhere else
orbits the camera, exactly as it does over empty space.

There is no taxonomy. A tree and a chimney are both a rectangle and a height,
they are both measured identically, and what the thing actually is, is already
obvious from the imagery underneath it. Naming one is optional.

Obstacles are **global**: they belong to the world, not to a plan, every plan
sees all of them, and they are drawn on the map whichever view you are in.
Nothing about them ever reaches the aircraft — the KMZ is untouched. This is for
you, at the desk, before you fly.

### What the check measures

The flight is the polyline through the exported waypoints, including the long
legs between one pass and the next — which is exactly where the surprises live,
because a leg descending from the grid to the lowest orbit ring cuts diagonally
across the site. For every leg and every box, `js/collide.js` computes the
distance from the segment to the box and grades it:

| | |
|---|---|
| **strike** | the leg passes through the box |
| **near** | it comes within the clearance, default 5 m |
| clear | neither, and the distance is still reported — "clear by 18 m" is the answer to the same question |

Distance from a point to a box is convex, and a segment is affine, so the
distance along a leg is convex in one variable with a single minimum. Ternary
search walks straight to it. That matters: sampling a leg at its waypoints would
walk right past a closest approach that falls in the middle of a long one, which
is the case that kills aircraft. Each box is dismissed by a cheap bounding-box
test first, so a realistic plan with thirty obstacles is measured in ~3 ms.

Strikes and near misses are red and amber wherever they appear — the boxes on
the map, the legs of the path, the rows in the list, the solids in the 3D view.

### Adjust

When something is hit, a bar appears over the map and the 3D view: what the
flight goes through, and one **Adjust** button. It searches for something the
planner can change that clears the site, applies it, and says what it did.

It has two knobs, tried in the order a person would try them:

1. **Altitude.** One number, the one the resolution hint is about, and it fixes
   anything the flight passes *over*.
2. **Orbit offset.** When climbing cannot work, the reason is almost always
   something standing *beside* the ring — a mast, a gable end — which the orbit
   goes around at every height. Pushing the ring outwards is the fix, and it
   costs only the orbit pass rather than the resolution of the whole flight.

Neither is guessed. Every candidate is a real trial plan, measured; a value is
only applied if its own trial came back with nothing hit and nothing inside the
clearance. When no combination works, it says so and tells you to move the box —
because that is the honest answer, and a button that shrugs is better than one
that lies.

### Raising the altitude, honestly

When something is hit, the panel offers a single fix: raise the altitude to a
number that clears everything. That number is found by **replanning at it and
measuring the result**, not by adding the clearance to the tallest box.

The arithmetic answer is wrong in a way that matters. Raising the altitude lifts
the grids, but the orbit rings spread *downward* from it, so the leg that
descends to the lowest ring still crosses the site — and clears nothing. On one
measured scene the arithmetic floor was 31 m and the altitude that actually
cleared it was 61.

Climbing helps monotonically in any scene worth planning, so the search is a
binary one over the slider's range, to the metre, in about eight trial plans.
The ceiling is tested first: if the highest the slider goes does not clear the
site, nothing does, and that costs one trial rather than a march up the range.
It is a search, not a proof — what makes the answer safe is that only an
altitude whose own trial came back with no strikes and nothing inside the
clearance is ever offered. When none does, nothing is offered, because the
honest answer is to move the box.

### What it does not know

Every height in this app is above the takeoff point, obstacle heights included,
so a box on a slope is only as right as the height you gave it. The check knows
nothing about the climb out from home, the return leg, wind push, or GNSS error
beyond whatever you put in the clearance. And a box is a box: it encloses the
real thing, which errs on the safe side for a tree and badly misjudges a
gable roof's ridge if you typed the eaves height.

Obstacles also block the **camera**, not just the aircraft: the coverage score
stops counting a surface it can only see through a box. They are never scored
themselves — a tree next to the house is not a surface you failed to photograph.

## Two views, tied together only when you say so

The map and the 3D pane keep their own cameras. That is the useful default:
you pan the map to find the next thing while the 3D stays on what you are
working on, and a shared camera would take that away.

So each pane gets a button that points the OTHER one at what it is showing —
under that pane's own controls, on the side of the divider it belongs to. They
are only offered when the pane they read from is on screen: there is no sense
in aiming the 3D at a map you cannot see.

They meet in the middle rather than sharing state. The map speaks lat/lon and a
zoom; a 3D view speaks local metres and a camera distance. Neither is converted
into the other — both answer *where are you looking, and how much ground is in
shot*, a centre and a span, and that is the whole interface. Both 3D renderers
answer it, so the app syncs whichever one is up without knowing which.

Syncing the map picks the zoom that shows **at least** the span the 3D had, so
a round trip can come back one level wider. That is the safe direction: you
see everything you were looking at.

## Overhead lines

Their own switch in the left stack, on the map and in the survey at the same
time — because a wire is a hazard and not a backdrop, which is why it is not
one of the ground choices below. Press it and it asks the register about
whatever is on screen; pan somewhere new and press again, and the field you
were just looking at keeps its wires. They are cached between sessions, since a
wire does not move.

**Why they are not the LiDAR's job.** They cannot be. No wire class appears in
any tile sampled — see the survey notes above — and `tools/wire-spike.mjs` is a
full attempt at recovering them by rule, kept as a negative result: a wire is a
thin band with air beneath and a tree is a solid column, which is a real
distinction that still finds nothing but roof ridges and bare winter branches.
Filtering on it leaves zero candidates on both tiles. So the surface can show
you every building and every tree and will never show you the one thing most
likely to bring the aircraft down. That comes from BDOT10k, which knows where
they run and not how high they hang; the height is the one the voltage implies,
and it is drawn as confidently as the geometry it hangs on.

In the survey view each vertex is lifted by the ground under it, because a
wire's height is metres above that ground and not above your takeoff point —
drawn at one altitude a run sinks into the first rise it meets. A vertex with
no surveyed ground beneath it is dropped rather than guessed.

## What the flight is drawn over

Three answers to one question, as a segmented picker under the view tabs
whenever a 3D pane is on screen — the same shape as the basemap picker,
because it is the same kind of choice. It rides in the URL.

| | |
|---|---|
| **simple** | the grid, and nothing else |
| **imagery** | the map's own tiles on a flat plane — the default |
| **survey** | the LiDAR as a real surface, with the flight inside it |

It was two independent toggles — imagery on/off and survey on/off — which is
two controls that can disagree about one thing. There is one ground under a
flight, so there is one setting for it.

Imagery is the default. It was opt-in while it was the only thing the view
could put under a flight and it looked like a debug overlay; a flight over bare
grid is the least useful of the three.

**What it is not.** Satellite imagery is a photograph, not a model of the
ground. Anything with height leans away from nadir, so a roof gets painted
metres from the walls holding it up. That is fine for knowing where you are and
misleading for judging clearance — which is the question the 3D view exists to
answer. The boxes are the truth; this is context.

**How much ground.** The plane covers the plan's own box unioned with every
waypoint — an orbit ring stands well outside the box it circles — plus 30%.
It was 12%, which ended the world a few metres past the outermost waypoint and
read as the flight sitting on a platform the shape of itself. Widening it alone
would have made the imagery blurrier, because the zoom is chosen to fit a tile
budget: the budget went from 24 tiles to 48 in the same change.

### Doing it in a 2D canvas

Canvas 2D has only affine transforms, and a ground plane under a perspective
camera is a homography, so no single transform maps a tile onto its footprint.
The fix is what software renderers used before hardware did it for them: cut
each tile into cells and use a per-cell affine, which converges on the right
answer as the cells shrink. Cell count follows how much screen the tile covers
and halves mid-drag. Measured on a real site, a full redraw with imagery is
about 1.5 ms.

Two details that are not obvious:

- **The tiles taint the canvas and that is fine.** Esri sends no CORS headers,
  so requesting them anonymously would fail the load outright. Left alone they
  draw normally and merely block reading pixels back, which this view never does.
- **Two triangles sharing an edge each round it their own way**, and the
  half-pixel neither claims shows up as a grid of hairlines across the ground.
  Each clip is nudged outwards about its centroid to close them.

### Why not reuse Leaflet's tiles

Tempting, and wrong twice over. Measured: a second `new Image()` for a URL the
map already fetched costs **0.2 ms and zero bytes** — the tiles carry
`max-age=86400`, so the browser's own cache already does the sharing, and
reaching into Leaflet's internals would buy that back at the price of a second
code path and images that vanish when it prunes.

And in split view, where both are on screen at once and reuse looks free, the
map at zoom 16 was holding twenty tiles **all at zoom 16**, for a site 48 m
across — about 30 pixels of imagery stretched over the whole ground. The map
picks its zoom for the map's viewport; the 3D ground is a much smaller patch
needing far more detail. They coincide only by accident. So: one loader, its own
zoom, and the browser cache makes the overlap free when it happens.

## How deep the imagery goes

`maxNative` in `js/basemap.js` is the deepest zoom Esri actually holds tiles
for. Ask past it and the service answers 200 with a grey "Map data not yet
available" tile -- a real image, so nothing errors and nothing looks broken
until you see it painted across the ground.

It sat at 19 as a conservative guess and that guess was costing real detail.
Measured against `World_Imagery`, z20 and z21 return distinct imagery
everywhere tried, open countryside included, and towns have real tiles at z22.
Only z23 is the placeholder everywhere -- and it is identifiable, because every
location on earth returns the identical 2521-byte tile:

    z19  krakow:942b58bf  wroclaw:524987fb  field:6730e54d   real
    z20  krakow:653118d1  wroclaw:869be651  field:880576fa   real
    z21  krakow:19ff8490  wroclaw:7f1273e7  field:f27d9de7   real in towns
    z23  every location:  f27d9de7                          placeholder

So satellite sits at 21 now, which is four times the detail you place points
on. Street and topo stay at 19: they are drawn maps and stop being useful long
before they stop being served.

Past `maxNativeZoom`, Leaflet upscales the deepest real tile rather than
requesting one that does not exist. The map allows 23, so there are two blurry
levels beyond the imagery -- worth having, because placing a point by eye
sometimes wants to be closer than the photograph goes. The library was never
the constraint here, and swapping it for a vector renderer would not add a
single pixel of aerial detail.

## The URL is the view

Where you are looking lives in the address bar, so a reload lands where you left
off and a link lands someone else there too:

    ?v=split&b=topo&c=50.06140,19.93659&z=19#plan=v1.eyJyIjpbNTAu…

| | |
|---|---|
| `v` | which pane — `map`, `split`, `3d` |
| `b` | basemap — `satellite`, `streets`, `topo` |
| `c` | map centre, `lat,lon` |
| `z` | zoom |
| `g` | `1` when the 3D ground shows imagery; absent means off |
| `#plan=` | the plan itself, as before |

One reader at startup, one writer, and nothing in between keeping a private
copy. Every control that changes the view — the tabs, the basemap picker,
panning, planning — goes through the writer; `moveend` fires once per gesture,
so a drag is one write and not one per frame.

**What is deliberately not in it.** The query is the camera; the hash is the
content; and some things are neither. The split-divider position and your
default basemap stay in `localStorage`, because they are preferences rather than
places — a link that forces your divider position and your basemap on somebody
is worse than one that does not. The basemap appears in both: the URL wins when
it names one, and `localStorage` answers a bare visit, so opening someone's
link does not permanently retune your own default.

The obstacle list is not in the URL either. It is global and synced, and putting
a few hundred boxes in a query string would trade a working store for a link
nobody can paste.

Restoring from a link does not animate. Partly because a link should land where
it says rather than fly there from a default somewhere else — and partly because
Leaflet's animated path waits on a CSS transition, which never completes in a
tab the browser is not painting, leaving the map showing one zoom while
believing it is at another.

## Undo

`cmd/ctrl+Z` steps back, `cmd/ctrl+shift+Z` (or `ctrl+Y`) forward, across
everything that matters: the rectangle, every capture control, and every
obstacle — added, moved, resized, renamed, deleted, or dragged taller in 3D.
Deleting an obstacle has no confirmation dialog, on purpose: undo is the better
answer to "are you sure", because it also works when you *were* sure and were
wrong.

The unit is a **snapshot**, not a command with an inverse. Commands are the
usual design and the wrong one here, because actions in this app are not
independent: dropping a box re-proposes the altitude, the ring count and the
pass mix at once, and touching any slider discards heights pinned in the 3D
view. Writing an inverse for each of those means writing the planner backwards,
and any one of them being slightly wrong is an undo that lands somewhere you
have never been. A snapshot of the rectangle, the control values and the
obstacle list is a few kilobytes, determines everything else — the plan is a
pure function of it — and cannot drift, because nothing is replayed.

Two things the snapshot model has to get right, and does:

- **A drag is one action, not forty.** Sliders replan on `input` and commit on
  `change`, so the whole drag is a single step. Committing a state identical to
  the present one is refused outright, or a slider clicked without moving would
  fill the stack with steps that undo to where you already are.
- **A box that arrived from the other device is not yours to undo.** Every
  snapshot on the stack predates it, so a plain restore would delete it —
  silently throwing away work done on the phone, the exact thing undo exists to
  prevent. A sync pull is rebased into the stored snapshots instead: as far as
  the stack is concerned, it was always there.

Restoring an obstacle writes it back as a *fresh* edit rather than rolling its
timestamp back. Sync merges by last-write-wins, so an undo carrying the old
timestamp would lose to the very edit it was undoing, and the box would spring
back on the next sync.

## One page, two kinds of tap

All you ever want from this app is one safe flight over a thing, and there are
only two questions on the ground: **what must the camera see**, and **what must
the aircraft not hit**. It used to ask them in three separate views -- a plan
you drew a rectangle in, an obstacle list, and a walk -- which were the same job
seen from three angles. They are one page now: a map you tap, and a band of
controls above it.

Tapping the map places a point. Which kind depends on which of the two buttons
is lit, and that is the only mode in the app:

- **Capture** — what the mission has to see. The footprint of these points is
  what gets flown, and the tallest of them is how tall the subject is.
- **Obstacle** — what the flight is checked against. Each is a small box the
  clearance check and the coverage score both read.

Both carry a height, because in both cases height is the question. A point
starts at 3 m -- a hedge, a van, a garden wall, the commonest thing you point at
and low enough that accepting it by mistake is not dangerous -- and the bar over
the map sets it, on the point you just placed or any earlier one. A wide thing
is several taps, the same way a wide capture is; there is no second gesture for
drawing an outline.

**A tap is the only way to place a point.** There were two for a while: a tap,
and *Capture where I stand*, which put one at the position the phone reported.
Two gestures for one thing meant two answers to "where exactly is this point",
and the second one carried a threshold, a box-growing rule and a live accuracy
readout to support it. It is removed. Marking a tree you are standing next to
is a tap on the map, with your own position drawn on it.

**One button over the map, and it is obstacle mode's.** It says *Obstacles
here*, and *here* is the map view: it pulls in what is already standing there.
It offered *Obstacle where I stand* before that, which was the wrong gesture
twice over. You do not walk to an obstacle -- a pylon is a thing you keep well
away from, and the wires that matter most cannot be stood under and read off a
phone -- and it put the one part of describing a site that needs no receiver
behind the one thing that does. A mission is planned at a desk with no fix at
all: pan to the site, tap *Obstacles here*, tap the corners of what you want
photographed.

**Getting back to what you are working on.** Pan far enough and your points are
off the edge with nothing on screen to say which way. A frame button on the map
puts them back in one tap, and appears only when the middle of the site has
actually left the view -- a control offering to take you where you already are
is clutter, and clutter on a map you are tapping costs more than it does
anywhere else.

**Markers are kept and updated, never rebuilt.** Clearing the layer on every
render is the simple version and it quietly breaks dragging: a render lands
between picking a marker up and moving it, and the element the browser is
tracking the gesture against is gone, replaced by a fresh one that never heard
about it. Anything that touches the site re-renders -- placing a point, the
coverage score arriving, an obstacle syncing in from the phone -- so the window
is not narrow. Markers are now keyed by id, moved and re-iconed in place, and
the one being dragged is left alone entirely.

**Searching for where the job is.** A mission usually starts from an address,
so there is a search on the map rather than behind a sheet. It takes a place
name through Nominatim, and it takes a bare `51.1103, 17.0553` without going
near the network -- a pasted pair of numbers is not a question for a geocoder.
A named result is framed to its own bounding box, because "Wroclaw" and
"Cybulskiego 22" want very different zooms and a fixed one is wrong for both.

**Both kinds of point drag.** You place them by eye against a photograph, so a
tap is a first guess rather than a commitment. An obstacle keeps its size and
height when it moves: the accuracy it was originally grown by is already baked
into its span, and dragging it does not make the phone any surer.

**A double-click zooms and must not leave points behind.** Leaflet reports both
clicks of a double-click as clicks, so zooming in used to drop two points on top
of each other, exactly where you were trying to look more closely. A tap now
waits 250 ms to find out what it is. The delay is the price of keeping
double-click zoom and it is paid on every tap, which is why it is as short as it
can be.

### A dome per thing, not a ring round the site

The perimeter orbit was a SITE-shaped answer to a THING-shaped question. One
ring at one radius around everything gives a 3 m wall and a 20 m tower the same
treatment and spends most of its length over the grass between them, when what
a reconstruction wants is angular diversity per surface. So every tall thing
gets its own dome, sized to itself: far enough back to frame its HEIGHT, never
closer than its own footprint plus the clearance, and rings that pull in as they
rise so the slant range stays even.

Framing the whole WIDTH is the tempting version and it is wrong -- it asks to
fit the entire footprint in one frame, so a 200 m site three metres tall gets a
260 m standoff, resolves nothing, and makes auto-fit fall back to a shutter
trigger nobody has seen work. Width is covered by going around.

**Obstacles are subjects too.** You marked them so the aircraft would go round
them, and going round them is precisely the flight that photographs them. One
tap does both jobs.

**What counts as one thing** is `subjectsOf`, and the scorer builds its surfaces
from the same list -- a plan optimised for one set of things and graded against
another is a plan optimised for nothing.

Eight taps round two buildings and eight round one H-shaped building are the
same point pattern. Nothing intrinsic separates them, and no fixed distance can
either: the corners of a single 30 x 20 m building are 36 m apart. What does
separate them is a gap out of proportion to the ones beside it. So the taps are
joined nearest-first into a minimum spanning tree and any link much longer than
the typical one is cut -- a house keeps its corners, two buildings forty metres
apart fall into two. Adaptive rather than a magic number, so it holds at the
scale of a shed and the scale of a terrace.

The footprint stays the whole hull even when the things inside it are separate:
you outlined that ground and the grids cover it, yard included. What gets a dome
is each thing.

A footprint has two dimensions, and squaring it off is a lie about a long thing.
An 80 x 16 m pair of buildings modelled as an 80 x 80 m block had the scorer
grading the yard between them as facade -- 61% where the real answer was 93%.
Subjects carry `spanX` and `spanY`; the scalar `span` stays because that is what
the RING answers to, having to stand outside the whole thing.

Three things this got wrong first, all found by drawing the plans and looking:

- **A ring never goes near its own centre.** The low ring is floored by anything
  it would pass close to, and the first version tested distance from the middle
  rather than closest approach to the *ring*. That collapsed the dome around
  every post in a row that had a post on each side -- the label said three rings
  and one was flown. The test is `|d - r| - span/2 < clearance` now, and the
  pass reports rings flown rather than rings asked for.
- **Getting from one dome to the next is a leg like any other.** A dome round a
  bush sits at three metres and the next is across the site, so the straight
  line between them went through the tree you marked. Each dome now climbs out
  to a transit height that clears the tallest thing; those waypoints take no
  photo, which is what `photo: false` means and what `js/wpml.js` now honours.
- **Auto-fit did not know about obstacles.** It searched for the lowest altitude
  that fit a battery and DJI Fly's waypoint cap, which over a statue in a
  courtyard sent the grids through the twelve metre walls. A plan that does not
  fly is not a fit, and the altitude search is where that has to be caught --
  by the time the collision warning appears the app has already recommended
  the flight.

Auto-fit runs by itself until you touch a control, and **Re-fit to the site** in
Advanced puts you back on it.

### What ten taps mean

The points define a footprint, and `js/shape.js` is the one place that turns one
into the other. A convex hull is the first answer: a tight cluster of taps reads
as an object, a spread-out set as an area, and the same gesture covers both.
Grid lines are then cut to that footprint rather than flown across its bounding
box -- cutting the LINE rather than dropping shots off a fixed lattice is what
keeps the spacing right, and it puts a shot on each cut end, which is the edge
of the thing and where overlap is thinnest.

It is a table rather than a rule because which shape is right is not settled.
A triangle of taps flies 56% of the grid its bounding box would, for 50% of the
area -- the difference being the edge lines that still have to be flown -- and
whether that is the right trade is a question for the aircraft rather than for
an argument. A second answer is a second entry in `SHAPES`, and the picker in
Advanced already offers the bounding box for comparison.

### The plan is always current; the clutter is a choice

Every tap replans. That sounds expensive and is not: building the flight and
measuring it against the obstacles takes **0.4 ms** on a 350-waypoint site.
Scoring the coverage takes **70 ms**, which is the difference between a tap that
lands instantly and one that stutters -- so that one alone waits 250 ms for you
to stop tapping, and the coverage tile reads `…` until it catches up. Nothing
else is deferred, and no number on screen ever belongs to a plan that is not the
one your points describe.

What *is* a choice is whether several hundred waypoints are drawn on top of the
thing you are tapping. The route toggle on the map (under the crosshair) turns
the flight off without touching it -- the numbers stay live, the 3D view keeps
showing it, and the map goes back to your points and their outline. Remembered
between visits, because it is a preference about how you work rather than about
this plan.

**Split** puts the map and the 3D view side by side, which is where the height
question gets answered: the map says where a point is, the 3D says how tall you
claimed it was and whether the flight clears it. Drag the divider, double-click
to even it up. On a narrow screen the panes stack instead, because half of a
phone screen is not a map.

### Testing find-me without going outside

The half of this app that matters most is the half you use standing in a field,
and a laptop indoors either has no fix at all or has one from a Wi-Fi lookup
several kilometres and several minutes away. Neither exercises the code.

`js/gpsmock.js` is a pretend receiver, and it is **not part of the app**:
nothing imports it at load time, so on a phone, on GitHub Pages and in every
ordinary run the file is never even fetched. The address bar turns it on.

    ?mockgps                 drop the puck in the middle of the map
    ?mockgps=50.06,19.93     put it somewhere specific
    &acc=12                  report +/-12 m instead of the default +/-4
    &age=180                 report a fix three minutes old, for the stale path

Drag the puck to move. Everything that asks the browser where you are gets its
position, accuracy and age, so the readout after centring and the "from a fix
three minutes old" line can both be provoked on purpose. There was more to
exercise before *Capture where I stand* was removed -- the box-growing and the
+/-30 refusal -- and with it went the reason to pretend to be vague.

### What a rectangle became

Every plan saved before this carried a rectangle, and a rectangle is its four
corners -- so a v1 code opens as exactly the footprint it always described, with
v1's subject-height slider becoming the height of each corner. Nothing in the
library was lost, and nothing about the obstacle records changed either: a
tapped obstacle is stored as the small box it always was, which is why the sync
service needed no redeploy.

## Saved plans, and sync between devices

Plans are saved by name in the browser, and a plan is only its code, so the
whole library is a few kilobytes. **Saved plans** in the menu: Load one to go to
it, Export it as KMZ without disturbing what is on screen, or delete it. Naming
and saving happen where the plan is, not here. That alone needs no server and no
account.

Sync adds the other device. Each install makes up its own **sync key** the first
time it needs one (`js/service.js`) and that key is the library: saving syncs by
itself, and the Sync button is only for a page that was already open. Both
devices push to the service in `server/`, which namespaces storage by the key's
SHA-256 — what is stored cannot be turned back into a key. Merging is
last-write-wins per plan id, with deletions as timestamped tombstones so
removing a plan on the phone removes it on the Mac. Client and server run the
same merge on purpose, from `sync/protocol.js`, and agree on what a key may
look like from there too.

To share one library between **your own** devices, copy the key — it is shown in
the Plans panel, and touching the field selects it — and paste it into the
other device. Whatever that device already had merges in. That is one step more
than it used to be, and it buys the thing that matters: two people no longer
share a library.

Until 2026-09-09 the key was a single constant compiled into the app, so there
was nothing to copy. That worked for exactly one person. The cap below is
applied to the **merged** list, so a second user's plans would have silently and
permanently evicted the first's — the newest 500 live records survive and the
rest are dropped without a tombstone or a word. Isolation was the fix, and the
server needed no part of it: it checks the *shape* of a key and never a value.

The key is still a name and not a password — anyone who has yours can read and
write those lists, which is the trade for having nothing to sign up for. A real
login replaces the generated key with an account id and sits in front of the
same storage; nothing about the shape has to change.

Obstacles are the second list and ride the same machinery: same key, same
last-write-wins merge, its own route (`POST /obstacles`) and its own file, so
the obstacles you marked on the phone are on the Mac too. The local-first store, the
merge and the round trip live once in `js/synced.js`; `js/plans.js` and
`js/obstacles.js` only say what a record of theirs looks like. A client that
merged differently from the server would make a plan flicker between devices,
which is why both run the same rule on purpose.

Adding a list means redeploying the service, and until that happens the new
route 404s. The app says exactly that — *"the sync service has no obstacles
route — update the service"* — rather than the bare "not found" that would send
you hunting for a wrong URL. Nothing is lost while it waits: the list is
local-first, so the records are saved either way and the next sync sends them.

### There was a second backend, and now there is not

A Cloudflare Worker held these two lists for a while, and it made sense when
they were the only thing a server was needed for: a public URL that is up while
you are standing in a field, for nothing, with no machine to keep alive.

Then `server/` arrived for a different reason — LiDAR tiles are too big to
decode on a phone — and the sync routes were built into it as well, byte for
byte the same protocol. That left two implementations of two routes, and the
Node one importing its validation and its merge *from the Worker*, so the only
Cloudflare-specific file in the repo owned the rules for a service that is not
Cloudflare. The Worker is deleted. The rules moved to `sync/protocol.js`, which
belongs to neither side; `server/` is the only implementation and the route
tests run against it over a real socket.

`server/` is hosted at **https://drone.topomatch.com** as of 2026-09-08, on a
home Linux box, as a second hostname on the Cloudflare tunnel that already
fronts another service there — the same tunnel and the same connector, not a
second one.

One address, in `js/service.js`, for the whole service: heights, overhead
lines, the rough model and both synced lists. Heights and sync each used to
carry their own copy of that rule and their own localStorage key, so hosting
this was two edits in two files that had to agree; it was one when the day
came, and turning on measured heights and two-device sync was that single
edit, because they were always the same decision.

### One service, and is it up

`js/service.js` holds one constant, and there is no way to choose. Briefly
there were three ways — a table of named backends in Advanced, a hostname rule
that sent a localhost page to a localhost service, and
`localStorage['dji.serviceUrl']` holding an address. All of them are gone.

Two is worse than one here. "Which service is this talking to?" could not be
answered from the source: it depended on the hostname the page happened to be
served from and on a value invisible in the UI. That is the wrong property for
the thing deciding whether a clearance is measured or guessed.

Losing the picker took the *none* state with it, and the
`if (!url) return { reason: 'no service' }` guards in `heights.js` and
`lines.js` that only that state could reach. Being unreachable is a different
thing and is still handled, by the request failing.

Developing against a local service means editing the constant. Mostly you
should not: the hosted service already holds the LiDAR, and re-fetching it per
laptop is hundreds of megabytes asked of a public agency for nothing.

**Check** stays, because the one question worth asking is still open — the
service lives in a tmux pane on a home box and does not survive a reboot. One
round trip to `/v1/health`, naming the address either way. It is the only
request in the app nobody has to make.

Every route needs the `X-Sync-Key` header now, not just the two list routes.
That gate used to sit inside them, which left `/v1/*` open — and a `/v1/tile`
miss downloads ~223 MB of LiDAR from GUGiK (measured on tile 724/724: four
sheets, 51–60 MB each), so an open data route was a pipe pointed at a public
agency rather than merely an unauthenticated read. The service checks the
*shape* of that header, not its value: a key compiled into a public app is a
name, not a secret. See `docs/2026-09-08-hosting-the-service.md`.

## Phone, controller, MacBook

The three devices each hold one piece and none of them talk: the phone has a
real GNSS receiver and knows where you are standing, the controller has the
mission folder, and only the MacBook can reach that folder over USB. The KMZ
does not have to make that trip, though — a plan is deterministic, so the same
box and settings rebuild the same file anywhere. What travels is a **plan code**:

```
v1.eyJyIjpbNTAuMDYzNzcsNTAuMDYyNzYsMTkuOTMyNDIsMTku…      (~200 characters)
```

1. On the phone, on site: **Where I am**, size the box, adjust.
2. **Copy plan link** — it copies a link and mirrors it into the page's URL, so
   AirDrop, Messages, or Notes all carry it.
3. On the MacBook: paste it into **Paste a plan code** in step 1, or open the
   link. The box, every slider, the passes and the profile come back exactly.
4. Install onto the controller from step 4.

The code carries the box corners to six decimals (about 10 cm) and the raw
control values rather than derived ones, so a restored plan is the same plan and
not a near miss. The test suite plans both ends and checks the waypoint counts
match.

If a KMZ reaches the Mac some other way — AirDropped from the phone, exported
last week, sent by someone else — step 4 takes a file directly instead of the
current plan.

Why not just point the phone at the Mac's dev server over Wi-Fi? Because browser
geolocation needs a secure context, and `http://192.168.x.x:8123` is not one, so
the phone would lose the only thing it was brought along for.

## Installing onto the controller

**From an Android phone, no Mac** (branch `android-install`, untested on real hardware yet): in Chrome on Android the
same panel talks to the RC directly over WebUSB -- the page speaks MTP itself (`js/webusb.js`, `js/mtp.js`,
`js/flymtp.js`), so it needs no server and works from a static site. Same rules as below: the validator refuses a bad
file, the replaced mission is downloaded to the phone before anything is deleted, and the written file is read back and
compared. iPhone cannot: Safari has no WebUSB. First try, step by step: `docs/2026-12-10-android-install-test-plan.md`.


DJI Fly has no import button, and on a controller with its own screen there is
no iPhone Files app to fall back on. Step **4 Install** in the panel does the
copy-rename-overwrite dance over `adb`, and shows the trade before it commits:

```
Planned mission            A1B2C3D4…0002
67 wp · 120 m · 3 passes → replaces 52 wp from 26 Aug, 12:00
```

It is deliberately not one click. Installing destroys a mission that is already
on the controller, so the panel lists every mission folder with its waypoint
count and date, you pick the one to lose, and the replaced file is copied to
`backups/` before anything is written. A KMZ that fails `check.mjs` is refused
rather than written, because a bad file does not fail visibly in DJI Fly — the
mission simply will not open, and you find out on site.

**View** next to a slot draws what is actually in it on the map — white dashes
over your plan — with its waypoint count, heights and drone enum. Overwriting is
destructive, so seeing the route you are about to replace is worth more than
reading the number of waypoints in it. `js/kmzread.js` does the reading:
central-directory zip parsing plus `DecompressionStream`, so a KMZ that DJI Fly
deflated opens in the browser with no dependency and no build step.

The `⤓` next to a slot pulls that mission back off the controller. A mission
DJI Fly wrote itself is the reference that settles what this aircraft expects:

```
npm run check -- ours.kmz pulled-from-controller.kmz
```

One-time setup: `brew install libmtp pkg-config`, and make a few throwaway
waypoint missions in DJI Fly. DJI Fly only lists folders it created itself, so
those throwaways are the slots — there is no way to add a mission, only to
overwrite one. A multi-part plan takes as many consecutive slots as it has
parts. Waypoint is a flight mode, so creating a dummy needs the aircraft
powered on and linked; you do not have to fly it.

Transports, in the order they are tried: **MTP** (a DJI RC), then any `adb`
device, then `Android/data/dji.go.v5/files/waypoint` under `/Volumes` (an SD
card or a mount), then `BRIDGE_DIR` if you set it. The API is loopback-only, so
planning from a phone against this server works but installing does not
(`BRIDGE_ALLOW_LAN=1` if you want it to).

### Why MTP, and why a C file in a repo with no build step

**adb does not work on a DJI RC 2 and never will.** Published work on this
controller (KATMAI, Android 11, Qualcomm QCS5430) found the adb interface held
offline, with key injection, wireless pairing, property toggles and reboot
flows all refused; root needed boot-image patching. The RC does expose a USB
still-image interface — class 6, subclass 1, which is MTP — and DJI leaves
`/Android/data` browsable through it.

Two things stand between that and a working install, and both cost more time to
rediscover than to write down:

**macOS hands the device to Image Capture.** `ptpcamerad` claims any still-image
USB device the moment it is plugged in, and libmtp then gets `LIBMTP PANIC:
Unable to initialize device` from a failed `libusb_claim_interface`. It is
launchd-managed and respawns instantly, so the fix is to kill it immediately
before each MTP command rather than once up front. That is what
`shooAwayImageCapture()` does, and it is the entire reason a controller that
"cannot connect" suddenly can. Android File Transfer holds the device just as
exclusively and its agent outlives the window, so it is on the same kill list.
When a claim still fails, do not trust the guess in the error message -- ask the
registry who actually has it:

    ioreg -p IOUSB -w0                       # the RC's node, named KATMAI-IDP…
    ioreg -p IOService -w0 -r -n "<that name>"

Each holder shows up as an `AppleUSBHostDeviceUserClient` child named after its
process.

**Losing the device for a moment is normal, so one retry is part of the call.**
Chrome, `adb` and Image Capture all come and go on the same interface, and
mtptool can lose the race in two ways. Either the claim fails outright, or the
claim succeeds, the session does not, and libmtp resets the USB interface and
reopens -- and *that* device can arrive with no storage enumerated at all.

The second one used to lie about what went wrong. mtptool fell back to storage
id 0, walked the path from nowhere, found nothing and reported
`no such folder: Android/data/dji.go.v5/files/waypoint` -- about a folder that
was there the whole time and had never been looked for. It now says
`device reported no storage` instead, and `mtp()` in `tools/bridge.mjs` treats
both failures as what they are: transient. Shoo the holders away, wait 600 ms,
go once more. A controller that is simply not plugged in is not in that set and
still fails immediately.

**libmtp's own CLI cannot write into a folder.** `mtp-sendfile` takes no parent,
so it aims at the storage root with storage id 0, and the RC answers
`get_suggested_storage_id(): could not get storage id from parent id`. Worse,
MTP object handles are per-session: a folder id read in one process is an
Invalid Object Handle in the next, so resolving a path and writing to it have to
happen inside one connection. `tools/mtptool.c` is fifty lines against the same
library that does exactly that — `ls`, `get`, `put`, `rm`, one session, path
resolved a level at a time. `tools/bridge.mjs` compiles it on demand and
recompiles when the source changes.

`tools/install.mjs` is the same thing from the command line.

## Checking a KMZ

```
npm run check -- mission.kmz                    # validate
npm run check -- mission.kmz from-dji-fly.kmz   # validate + diff against a real DJI file
```

`test/fixtures/dji-fly-mini5pro.kmz` is a two-waypoint mission created in DJI
Fly on a Mini 5 Pro and pulled off the controller. It is the reference for what
the aircraft actually writes, and the suite asserts the validator accepts it —
it did not, at first. DJI omits `takeOffSecurityHeight` entirely and numbers
action ids from 1, both of which the validator called errors, so it would have
refused a mission the drone itself produced. It also confirms the one value
nobody could verify from documentation: **DJI Fly on a Mini 5 Pro writes
`droneEnumValue` 68, `droneSubEnumValue` 0** — the same pair this planner
exports.

The validator enforces the WPML spec: required elements, enum values, speed and
gimbal ranges, contiguous waypoint indices, unique increasing action ids, action-group ranges
inside the folder, POI coordinates. It reads deflated archives, so you can point
it at a KMZ **DJI Fly generated itself** — and the second argument diffs the two
element vocabularies, which is the only way to find out what DJI includes that
this does not, short of flying it.

## Loading it onto the drone

DJI Fly has no import button. A mission lives as `waypoint/<UUID>/<UUID>.kmz`
and the app only shows folders it created itself, so installing means
overwriting the file inside an existing folder. `tools/install.mjs` does that
without any UUID typing:

```
npm run slots -- --dest /Volumes/<RC>/Android/data/dji.go.v5/files/waypoint
npm run install-mission -- mission.kmz --dest <that path>
npm run install-mission -- part1.kmz part2.kmz --dest <path>   # one slot each
npm run install-mission -- mission.kmz --adb                   # over adb instead
npm run install-mission -- mission.kmz --rename-only -o out/   # just prepare folders
```

With no `--dest` it looks for the waypoint folder under `/Volumes`, then falls
back to adb. It **validates before writing** and refuses anything with errors,
**backs up whatever it replaces** into `./backups/`, and asks before overwriting
unless you pass `--yes`.

You still have to create a throwaway waypoint mission in DJI Fly first — that is
what makes the folder. Restart DJI Fly after installing. On iOS the path is
`DJI Fly/wayline_mission/`.

## Format notes

`wpmz/waylines.wpml` is what the aircraft executes; `wpmz/template.kml` is
ignored by DJI Fly but the KMZ is rejected without it. Two details separate a
DJI Fly file from the enterprise/Pilot 2 files the public spec documents:

- namespace `http://www.uav.com/wpmz/1.0.2`, **not** `www.dji.com`
- `<wpml:author>fly</wpml:author>`, `droneEnumValue` 68 / sub 0

`droneEnumValue` 68 is what DJI Fly writes on the Mini 4 Pro; DJI publishes no
enum for consumer drones. If the Mini 5 Pro turns out to use a different value,
unzip a mission DJI Fly generated itself and change `PROFILES` in `js/wpml.js`.

## Layout

```
js/geo.js       local ENU frame, distances, bearings
js/camera.js    FOV / footprint / GSD from 35mm-equivalent focal length
js/planner.js   pass generation, auto-fit search, 200-waypoint splitting
js/wpml.js      template.kml + waylines.wpml + KMZ assembly
js/zip.js       store-only ZIP writer (a KMZ is a zip)
js/coverage.js  proxy site, surface sampling, visibility and occlusion scoring
js/obstacles.js the boxes standing in the field: model, store, local-frame AABB
js/collide.js   segment-to-box distance; what the flight hits and by how much
js/history.js   snapshot undo/redo, with rebase for changes that were not yours
js/tiles.js     slippy-map tile maths and an image cache, for the 3D ground
js/worldui.js   the obstacles pane: the list, the clearance, the draw button
js/synced.js    local-first list + last-write-wins sync, shared by plans and obstacles
js/view3d.js    hand-rolled canvas 3D view with camera frustums + coverage heat map
js/app.js       map, rectangle drawing, wiring
tools/unzip.mjs minimal zip reader (store + deflate) so DJI's own files open
tools/xml.mjs   minimal XML reader
tools/check.mjs WPML validator and structural diff
tools/install.mjs   install into DJI Fly's waypoint folder, with backups
tools/compare.mjs   score capture configurations against each other
tools/serve.mjs     no-cache dev server (stale ES modules are a nasty trap)
test/run.mjs    geometry, coverage, poses, KMZ structure, validator rules
```

## License

Source-available under the [PolyForm Noncommercial License 1.0.0](LICENSE): free to read, run, change and share for
personal, hobby, research and educational use. Commercial use needs a separate licence - open an issue to ask.
Copyright 2026 Andrzej Swaton (Communications Andrzej Swaton).
