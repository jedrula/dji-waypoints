# TODO

## First thing to do with a real device

Generate a waypoint mission in DJI Fly on the Mini 5 Pro, pull that KMZ off the
controller, and run:

```
npm run check -- theirs.kmz          # what does DJI actually write?
npm run check -- ours.kmz theirs.kmz # what do we write that they do not?
```

That single diff settles most of the open questions below — the drone enum, any
required element we are missing, and whether the namespace guess is right.

## Needs a real flight to confirm

Everything here is written to spec but unverified on hardware. Test in an open
area with RTH set sensibly.

- [ ] **`droneEnumValue` 68 / sub 0 on the Mini 5 Pro.** That is what DJI Fly
      writes on the Mini 4 Pro; DJI publishes no enum for consumer drones. If a
      mission is rejected, unzip one DJI Fly generated itself and compare, then
      fix `PROFILES` in `js/wpml.js`.
- [ ] **Distance-interval shutter (`multipleDistance` trigger).** In the spec,
      confirmed mostly on enterprise builds. It is ~10x cheaper in waypoints, so
      it is worth knowing. Currently labelled "unverified" in the UI and never
      auto-proposed unless waypoint mode cannot fit. Test: fly a small grid in
      interval mode, count the images on the card.
- [ ] **Frames per stop = 3 (pitch fan) — probably broken; delete it.** Emits 3
      `gimbalRotate` + 3 `takePhoto` in one waypoint's action group. Flown
      2026-11-08 at the Belvedere, Gioiosa Marea, a 20 x 20 m grid whose first
      stop carried 5 x (`rotateYaw`, `takePhoto`) then a `gimbalRotate` to -90
      and a sixth `takePhoto`: 15 photos instead of 20, in three timed runs of
      five (one per column), and that stop's one photo is nadir (the LAST
      gimbal setting) at the travel heading, 2 s before the next stop. DJI Fly
      on the Mini 5 Pro ran neither the turns nor the extra shutters. The pitch
      fan uses the same multi-`takePhoto` group, so it is almost certainly one
      frame, not three. Not yet flown on its own; if confirmed, remove
      `shotsPerStop` and README's "best buy in the table".
- [ ] **A heading fan needs a waypoint per heading.** `rotateYaw` inside a
      waypoint is ignored (above), so a cliff station that must look straight
      at the rock and to either side is several co-located waypoints, each its
      own `smoothTransition` heading, each counted against the 200.
- [ ] **Does the fan actually help?** Compare a single-frame capture against a
      3-frame capture of the same subject through the same 3DGS pipeline. The
      prediction is that it improves facade/roofline coverage but not geometry,
      since rotating about the optical centre adds no parallax.
- [ ] **Copy the 27–28 Aug flights off the aircraft and delete the 81
      duplicates.** Blocked on the USB link: reads fail with `Input/output error`
      after a few MB and the aircraft drops off the bus entirely within a minute
      or two. There is no card to pull — it is internal storage behind a USB
      mass-storage gadget. `tools/pull-media.py` retries around it and resumes,
      but QuickTransfer over Wi-Fi is probably the saner route. Copy
      `docs/2026-08-28-keep.txt` into `captures/`, verify the images decode, then
      delete `docs/2026-08-28-duplicates.txt`. Full detail in
      `docs/2026-08-28-duplicate-frames.md`.
- [ ] **Confirm the Timed Interval hypothesis on the controller.** The 28 Aug
      flight fired a ~1.4 s shutter straight through two hovers, 41% of the card
      wasted. That is a timed interval in the DJI Fly camera UI, not the
      mission's own trigger — but nobody has checked what the camera was actually
      set to, or whether that flight used a KMZ from here at all. Full write-up
      and the questions to ask in `docs/2026-08-28-duplicate-frames.md`.
      Until it is confirmed, the mitigation is only the pre-flight warning in
      `js/app.js`; there may be a KMZ-side fix that forces single-shot, but the
      WPML spec offers no obvious camera-mode action on the Mini series.
- [ ] **AEB / exposure bracketing.** Probably the biggest photorealism lever and
      it may need no KMZ change at all — set the camera to AEB in DJI Fly before
      the flight and see whether waypoint `takePhoto` fires the whole bracket.
      Clipped highlights poison the spherical-harmonics fit.

## Under-canopy capture (playground)

Supported via the orbit pass alone: altitude down to 3 m, negative orbit offset
to tighten the ring, and multiple rings for vertical parallax. Obstacle
avoidance stays active during a waypoint mission but only ever **brakes** — it
will not route around anything, and a brake mid-mission stops the flight.

- [ ] Confirm the drone holds a waypoint line under this particular canopy at
      all. GNSS is the real limit, not the planner.
- [ ] Walk the ring on foot first and check nothing thin (branches, swing
      chains, netting) crosses it — vision sensing is known to miss those.
- [ ] Check whether the ring altitude clears the equipment itself, not just the
      canopy.

## Coverage scorer

Geometric only, and deliberately so — it needs no renderer, GPU or training.
What it cannot tell you:

- [x] **Whether coverage predicts reconstruction quality.** ANSWERED 2026-09-16 —
      see `docs/2026-09-16-does-coverage-predict-quality.md`. The render loop was
      built (`../sim3dgs`), plans were flown in Blender, rebuilt blind through
      GLOMAP + Brush, and graded on 31 SHARED novel views against ground truth.
      `withLowAngle` and `meanSpread` predict quality at **r = 0.979**;
      `meanViews` at 0.919; camera count at 0.843; and **`good%` at r = 0.000**,
      because it reads 98-100 for every plausible plan. The readout now leads
      with low-angle, and `summary.risk` hard-warns on nadir-only and
      few-azimuth plans, both of which reconstruct WARPED at ~100% registration.
      Both of the warned-about traps were real: SfM on synthetic imagery was
      gated against the real capture first (features 1.92x, consecutive inliers
      0.99x — comparable), and nothing is scored by rendering from a splat that
      made it, which is why the eval poses are ones no plan flies.
      Still open: one scene only, 64-frame budget, no slope, n = 1 per cell.
- [ ] **Thin structures.** The proxy is boxes. Chains, bars and netting are
      where real playground captures actually fail, and a box proxy says nothing
      about them.
- [ ] **The real site.** The proxy is still a guess at the layout. Obstacles
      drawn on the map now occlude, so the score knows what it cannot see
      through — but the surfaces being *scored* remain the generic cluster.
      Letting a drawn box stand in as the subject, or importing a mesh, would
      make the score specific to the place. Left out on purpose for now: it
      changes what the Coverage percentage means, and a number that quietly
      changes meaning is worse than a number that is only a guess.

- [ ] **Nothing gets under an overhang.** With rings and cross passes, low-wall
      coverage plateaus around 85%; the remainder is surface at the bottom of
      narrow gaps that only a camera inside the gap would see. Tighter cross
      passes, or lines aligned to the gaps rather than to the box axes, are the
      obvious next thing to measure.

## Surround ring

The outward-facing pass. On by default, and the first thing auto-fit drops.

- [ ] **The far field is a panorama, not measured geometry.** Two stations on
      opposite sides of the ring look along opposite azimuths and share no view,
      so nothing distant is triangulated by this pass alone. What gives it depth
      is the inward orbit looking over the box at the same landscape from the
      far side of the ring — which means the ring is worth much less with the
      orbit switched off, and nothing in the app says so. Whether the background
      gaussians actually land at a sensible depth is a question for the render
      loop, not for the geometric scorer.
- [ ] **The connection to the rest of the capture is indirect, and conditional.**
      A surround frame contains none of the subject — the camera points away from
      it — so nothing ties this image set to the others directly. What ties it is
      the inward orbit looking *over* the box at the same distant landscape from
      the far side of the ring, which only happens while the orbit's tilt is
      shallow enough to put the horizon inside its frame (top edge = orbit pitch
      + 28.4°). Measured on what the planner actually proposes: a playground at
      12 m clears it by 6–19°, a house at 28 m by 15° on the top ring, and a
      200 x 150 m site at 116 m misses it by 11°. The last of those is also where
      auto-fit drops the ring for flight time, so the two coincide today — but
      that is luck, not design. Nothing warns you if you force the ring on under
      a steep orbit, where it may reconstruct as a disconnected component.
- [ ] **The ground just outside the ring is only ever seen edge-on.** The frame
      is tilted so its top edge is at the horizon, which puts its bottom edge on
      the ground roughly `altitude / tan(53°)` metres *beyond* the drone — 30 m
      out at 40 m altitude. The grids stop at the box. The annulus between them
      falls to the orbit frames looking across from the opposite side of the
      ring, at more than twice the range and at a grazing incidence the coverage
      scorer would reject on a wall. A second, steeper fan angle would fill it
      properly, at double the frames; whether that ground matters depends on the
      site.
- [ ] **The coverage score cannot see the point of it.** The scorer measures the
      proxy subject, and this pass is aimed away from it, so switching the ring
      on moves Coverage by exactly zero while the waypoint and time counts climb.
      That is honest but it reads like a bug. Scoring the surroundings needs a
      model of the surroundings, which is the same missing piece as
      "the real site" under the coverage scorer above.
- [ ] **A mission read back off the controller does not know the ring is a
      ring.** `inferPass` in `js/route.js` guesses from pitch and heading mode;
      a surround waypoint looks exactly like an oblique one, so a read-back
      route draws it in the wrong colour. Outward yaw relative to the route
      centroid would identify it.

## Walking the site

- [ ] **A phone fix is the whole ballgame, and it is worst where this matters.**
      Under the canopy that makes walking worth doing, a phone routinely reports
      ±15 m and worse. The box is grown to match and a fix past ±25 m is refused,
      but a grown box is a blunter instrument than a drawn one, and enough of
      them will push the altitude up for no reason. Nothing yet averages several
      seconds of fixes at one stop, which is the obvious next lever.
- [ ] **A stop is a square, and the thing is not.** Same limitation as every
      other obstacle here, but felt harder: you are standing beside a hedge or a
      row of trees and there is no way to say "this, for thirty metres that
      way". Two stops at either end of a line obstacle would model it, and that
      is the same two-point-with-sag primitive the obstacle notes already want.
- [ ] **Heights are above the takeoff point, not above where you are standing.**
      On a slope those are different numbers and nothing in the app knows the
      difference. Walking a sloped site is exactly when you would not notice.
- [ ] **The walk cannot correct itself.** Undo takes back the last stop; there
      is no way to fix the height of stop 2 from the Walk pane. The Obstacles
      list can do it, which means switching panes mid-walk.

## Known limitations

- [ ] **3D view shows only the world you drew.** Obstacles now appear as solids
      and the legs that hit them are struck in red, but nothing is there unless
      you drew it — no terrain, and no trees you did not box. A flight can still
      look perfectly clear and be blocked by something nobody told it about.
- [ ] **Cross passes use `smoothTransition` heading with an explicit yaw.** That
      is how the camera is held side-on. It is in the spec and validates, but it
      is a different heading mode from the other passes — check on the first
      flight that the aircraft actually holds the commanded yaw.
- [ ] **Exposure consistency across a long capture.** Splats bake the lighting,
      and a capture spanning changing light shows a warm-to-cool gradient. Lock
      exposure and white balance; fly multi-part missions back to back, not an
      hour apart.
- [ ] **The shot fan can point at the sky on a low orbit.** The fan is centred
      on the pass pitch, so a near-horizontal orbit at 5 m fans up to ~+16 deg
      and photographs canopy. Either clamp the fan to the aimed pitch or bias
      it downward at low altitude.
- [ ] **Flat-ground assumption.** The planner holds one constant AGL altitude
      over a horizontal rectangle. Terrain that rises inside the box eats the
      clearance, and a vertical subject (a climbing crag, a building facade,
      a quarry wall) is the wrong shape for this pattern entirely — that wants a
      grid in a *vertical* plane with the gimbal near 0 deg, which is a separate
      pass type, not a parameter.
- [ ] **No terrain following.** `executeHeightMode` is `relativeToStartPoint`,
      so altitude is relative to takeoff, not to the ground below. Fine for flat
      sites, dangerous on slopes.
- [ ] **Split missions restart mid-line.** Over 200 waypoints the plan is cut
      into equal chunks, which can land a boundary in the middle of a grid leg.
      Splitting on pass boundaries would be tidier.
- [x] **No obstacle awareness.** ~~Nothing knows about trees, masts, or
      wires.~~ Boxes drawn on the map are measured against every leg of the
      flight (`js/collide.js`). What is still missing:
- [ ] **Obstacles are boxes and the world is not.** A box encloses a tree, which
      errs safe; it badly misjudges a gable roof if you typed the eaves height,
      and it says nothing about a wire between two masts — which is the thing
      most likely to actually take the aircraft down. A two-point line obstacle
      with a sag would model that properly.
- [ ] **Adjust has two knobs, and the site may need a third.** Altitude and
      orbit offset are what it searches. Dropping a pass, shrinking the box or
      moving it are all real fixes it will never suggest, and it says "move the
      box" rather than pretending otherwise. Searching over pass selection is
      the obvious next one, but it changes what the capture IS, which is a
      different kind of suggestion from changing a number.
- [ ] **Ground imagery is flat, and the world is not.** Tiles are painted on
      z = 0. Roofs lean away from nadir so they land beside their own walls, and
      on a slope the imagery is level while the ground is not. It is context,
      never a clearance check -- which is why it is off by default. Draping over
      a terrain mesh would fix the slope half; nothing cheap fixes the lean.
- [ ] **One zoom for the whole ground.** A single zoom is chosen for the whole
      patch, so a plan spanning a large area gets coarser imagery everywhere
      rather than finer tiles near the camera. Per-tile zoom by screen size is
      the usual answer if it ever matters.
- [ ] **The URL carries the view, not the whole app state.** Pane, basemap,
      centre, zoom and the plan are in the address bar; the selected obstacle,
      the split-divider position and the obstacle list are not. Going further --
      one state object, URL as the only source of truth, every render derived --
      is a rewrite of app.js rather than an addition to it, and the payoff over
      what is there now is small. Worth doing if the wiring ever starts
      disagreeing with itself; not worth doing pre-emptively.
- [ ] **A press on an obstacle drags the obstacle, never the capture area.**
      Obstacles sit above the area so they stay clickable inside it, which means
      the area cannot be grabbed through one. Undo covers the mistake, but a
      modifier key, or dragging the area only by its edges, would avoid it.
- [ ] **Undo does not cover saved plans.** Deleting one from the library is
      still permanent. The obstacle list and the plan on screen are undoable;
      the library is a separate store and was left alone deliberately, but the
      asymmetry will surprise someone.
- [ ] **The check ignores the climb out and the return.** It measures the
      planned path between waypoints. Takeoff, the flight to the first waypoint
      and RTH are all unmodelled, and RTH in particular flies a straight line at
      a set altitude across ground nobody checked.
- [ ] **Rectangles only, axis-aligned.** A building at 30 degrees to north needs
      an over-sized box to enclose it, which then reports strikes that are not
      real. A rotation handle would fix it; so would drawing a polygon.

## Getting a mission onto the controller

Both of these come from the same fact, learned the hard way on 2026-09-10: the
page cannot touch USB. Everything that talks to a controller lives in
`tools/bridge.mjs`, and it runs because `tools/serve.mjs` -- a Node process on
the machine -- imports it and serves `/api/controller`, `/api/slots`,
`/api/slot` and `/api/install`. That is what kills ptpcamerad, compiles
mtptool and drives libmtp. On GitHub Pages those routes 404 and the Fly panel
correctly treats itself as absent, which means **installing only ever works on
the machine running the dev server**. Nothing in the browser can change that:
WebUSB cannot claim a still-image interface macOS has already handed to
ptpcamerad, and DJI's own app owns the folder we write into.

- [ ] **An export somebody can carry.** The Export button hands you a KMZ and
      nothing else, and a KMZ on its own is not enough: DJI Fly only lists
      mission folders it created itself, so the file has to land at
      `Android/data/dji.go.v5/files/waypoint/<UUID>/<UUID>.kmz` where `<UUID>`
      is an existing folder -- named after itself, inside itself. Get the name
      wrong and Fly shows nothing and says nothing.

      So: export a zip carrying the KMZ already named for a slot the panel can
      see, plus a plain-text note saying which slot it is, where it goes, and
      that a throwaway mission made in DJI Fly is what creates a folder to
      overwrite. When no controller is plugged in, name it for a placeholder
      and say so. The instructions are the deliverable as much as the file is.

- [ ] **An Electron build, same repo, same source of truth.** The app is
      already two halves that meet over `/api/*`: static files, and a Node
      process with a USB cable. Electron is exactly that pair in one window,
      so the port is packaging rather than a rewrite -- main process imports
      `tools/bridge.mjs` as it stands, renderer loads the same `js/`, and
      `js/service.js` keeps pointing at the hosted heights service.

      What it buys is the thing that hurt today: portable, downloadable, and
      able to write to the controller without anybody starting a server from a
      terminal. What to keep honest: ONE source of truth. The moment the
      Electron build has its own copy of the planner, this repo has the bug it
      has spent a year avoiding -- see the note in CLAUDE.md about the
      Cloudflare Worker owning rules for a service that was not Cloudflare.

- [ ] **NEXT (2026-12-10, Andrzej: "next todo should be android automation"): install from an Android phone, no Mac.** Asked for 2026-10-11 ("from
      the cloud ... or from a phone"). The cloud is out: DJI Fly has no import
      and syncs no waypoint missions, so the file has to arrive over USB. The
      WebUSB refusal above is a macOS fact -- ptpcamerad holds the interface.
      An Android phone is a USB host with no such daemon, and Chrome on
      Android has WebUSB, so the page itself might speak MTP to an RC 2 on a
      USB-C cable and do what `tools/bridge.mjs` does, from GitHub Pages.
      Unverified on every point that matters: whether Android leaves the
      interface unclaimed, and whether DJI exposes `Android/data` the same way
      to a phone as to a Mac.
      **Built 2026-12-10 on branch `android-install`** (MTP in JS over WebUSB,
      behind the existing Controller panel; tested against a fake controller).
      Next: the first real try, docs/2026-12-10-android-install-test-plan.md --
      its step 3 answers both open questions before anything is written.
      iPhone cannot: Safari has no WebUSB and iOS has no USB host for this.
      What still works there is the plan link to a machine with the bridge.

      **One mission on the controller, by convention** (Andrzej, 2026-10-12).
      The phone holds the library -- a new plan or a saved one -- and Sync
      overwrites the one slot; nothing is ever chosen on the controller. That
      deletes the slot picker and the "replaces 52 wp from 26 Aug" trade from
      this path. The slot still has to exist first (Fly lists only folders it
      created), so the first sync says to make one throwaway mission in Fly.
      Known cost: a plan split over the waypoint cap needs one slot per part,
      so a 3-part mission means 3 slots, or one sync per part flown between
      syncs. Start with one slot and a split plan synced part by part; add
      slots only if that proves painful in the field. Andrzej agreed
      2026-10-16, on one condition: it only works if syncing is seamless. So
      the phone remembers which part is next and offers it as the one tap
      ("Sync part 2 of 3") -- picking the part by hand in the field is the
      friction that would sink it.

## Ideas, unprioritised

- [ ] Vertical-face mode for crags and facades (see flat-ground note above).
- [ ] Polygon / freehand area instead of a rectangle only.
- [ ] Save and reload a plan (JSON), so a site can be reflown identically.
- [ ] Export the plan as plain KML to eyeball in Google Earth before flying.
- [x] **Orbit photos aim at the ground, not the planned pitch** (fixed 2026-12-10: POI written at the aim height; VERIFY on the next orbit flight with `node tools/pitch_check.mjs <photos> <kmz>`) (docs/2026-12-10-gimbal-aims-at-poi.md): towardPOI makes
      DJI aim the gimbal at the POI, which we write at height 0 - photos 2-10 deg steeper than planned. Write the POI at
      the aim height (or use explicit yaw), then re-check on the next flight.
